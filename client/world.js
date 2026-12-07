import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { TEXTURE_NAMES } from "./textures.js";
import { buildRoadNetwork, simplifyPolyline } from "./roadNetwork.js";
import { applyMaterialShader } from "./materialShaders.js";
import {
  ROOF, SURFACE, asBuildingPart, buildingStyle, indexBuildingGeometry, roofColorFor, shadeColor, trimBuildingPart,
} from "./buildingStyle.js";
import { FLAT_TERRAIN, RELIEF, deckProfile, groundRelief, loadTerrain } from "./terrain.js";
import { tunable } from "./tuning.js";
import { PROPS, baleGeometry, benchGeometry, huntingStandGeometry, litterBinGeometry, mailboxGeometry, wheelieBinGeometry, woodpileGeometry } from "./props.js";
import { WILD_PLANTS, bushGeometry, gridSpots, inClump, lineSpots, positionHash, reedTuftGeometry, ringSpots } from "./wildPlants.js";
import { buildPlots, createPlotZoneIndex, findMedianRails, gardenPath, gateInterval, houseDoor, isDualCarriagewayCandidate } from "./roadsideDetails.js";

/**
 * game.json "world": land use, road and building classes, colours ("#rrggbb" in the JSON),
 * bridges, underpasses, ditches and garden details. Read by the main thread and the tile
 * worker alike (both apply the same game.json), so tiles stay seamless.
 */
const WORLD = tunable("world", {
  roadStyles: {
    major: { color: 0x606b72, rank: 6, y: 0.15 },
    arterial: { color: 0x747d81, rank: 5, y: 0.14 },
    local: { color: 0x898a84, rank: 4, y: 0.13 },
    service: { color: 0x92928a, rank: 3, y: 0.12 },
    pedestrian: { color: 0xa5a394, rank: 2, y: 0.11 },
    path: { color: 0xaaa58e, rank: 1, y: 0.10 },
  },
  /** OSM highway types drawn in each road style (anything else is a path). */
  roadStyleTypes: {
    major: new Set(["motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link"]),
    arterial: new Set(["secondary", "secondary_link", "tertiary", "tertiary_link"]),
    local: new Set(["residential", "living_street", "unclassified", "road"]),
    service: new Set(["service", "track", "construction"]),
    pedestrian: new Set(["pedestrian"]),
  },
  areaColors: {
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
  },
  grassyAreaKinds: new Set([
    "grass", "park", "recreation", "cemetery", "residential", "education", "religious", "orchard", "meadow",
    "village_green", "allotments",
  ]),
  // Tints of the lawn texture per land use (the texture already carries the green).
  lawnTints: {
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
  },
  // Land uses outside towns: grass grows wild there and roads have no kerbs.
  ruralAreaKinds: new Set(["farmland", "grass", "forest", "wetland", "orchard", "allotments", "farmyard"]),
  // How wild the grass grows by land use where it is not decided case by case (0 = mown).
  wildGrassByKind: { orchard: 0.45, allotments: 0.3, cemetery: 0.1, recreation: 0.05 },
  fieldMarginWidth: 2.2,
  // Natural land-use edges wander (edgeWarpOffset) by up to this many metres instead of
  // following the straight OSM segments; small polygons (< ~30 m across) wander less.
  areaEdgeWarp: { forest: 2.4, wetland: 2.2, grass: 1.5, water: 1.3, orchard: 0.8, park: 0.6 },
  // Width (m) of the ragged fringe a land use frays out into its neighbours (0 = clean edge).
  areaEdgeFringe: {
    forest: 3.5, wetland: 3, grass: 2.5, park: 2, orchard: 2.5, cemetery: 1.5, allotments: 2,
    recreation: 1.5, farmyard: 3, construction: 3,
  },
  // Generated trees keep this far (m) from water areas and waterway banks; mapped ones only
  // have to stand on dry land.
  treeWaterClearance: 1.5,
  // Land use without lawn: PBR set its colour is laid over ("road", "paving", "gravel", "lawn").
  // Paved sets get the wet-road shader (puddles), "lawn" the grass ground shader.
  areaTextures: {
    parking: "road",
    industrial: "road",
    plaza: "paving",
    retail: "paving",
    commercial: "paving",
    construction: "gravel",
    farmyard: "gravel",
    playground: "gravel",
    flowerbed: "gravel",
    wetland: "lawn",
  },
  texturedAreaKinds: new Set([
    "grass", "park", "forest", "recreation", "cemetery", "residential", "education",
    "orchard", "allotments", "religious",
  ]),
  areaRanks: {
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
  },
  pavedSurfaces: new Set([
    "paving_stones", "sett", "concrete:plates", "concrete", "unhewn_cobblestone", "cobblestone", "bricks",
  ]),
  noWindowKinds: new Set([
    "industrial", "warehouse", "manufacture", "garage", "garages", "shed", "outbuilding", "hut", "roof",
    "silo", "transformer_tower", "ruins",
  ]),
  residentialKinds: new Set(["detached", "house", "residential", "yes", "terrace"]),
  houseKinds: new Set([
    "house", "detached", "semidetached_house", "terrace", "bungalow", "farm", "cabin", "villa", "static_caravan",
  ]),
  shedKinds: new Set([
    "garage", "garages", "shed", "carport", "hut", "outbuilding", "allotment_house", "kiosk", "service", "roof",
  ]),
  // The terrain depth pass lies this far below the ground (deeper than any ditch).
  terrainDepthDrop: 0.8,
  // Laying geometry on the terrain (drapeTile): longest edge kept, and how far (m) the terrain
  // under an edge may stray from a straight line before it is split.
  drapeMaxStep: { ground: 32, solid: 16 },
  drapeTolerance: { ground: 0.05, solid: 0.02 },
  roadSurfaceColors: {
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
  },
  nonDriveableWayTypes: new Set([
    "footway",
    "pedestrian",
    "cycleway",
    "steps",
    "path",
    "track",
    "bridleway",
    "corridor",
    "platform",
  ]),
  // Polish defaults used when a road has no maxspeed tag (only where the default is unambiguous).
  defaultSpeedLimits: {
    living_street: 20,
    residential: 50,
    motorway: 140,
    motorway_link: 140,
  },
  // Bridge structure (m): cornice (gzyms) beyond the deck edge and its height above the deck,
  // slab depth under the deck, railing height above the cornice, posts spacing.
  bridge: { cornice: 0.45, corniceHeight: 0.22, slab: 0.75, railing: 1.05, postSpacing: 2 },
  majorBridgeRoads: new Set([
    "motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link",
  ]),
  // An underpass pit: the ground along a road over a tunnel drops by more than this (m) and
  // rises back within this many metres either side of the crossing.
  underpassDepth: 1.0,
  underpassReach: 40,
  // Tunnels up to this long (m) under ways that cross them in a pit are opened as underpasses.
  underpassMaxLength: 120,
  // Steepest grade (smoothstep peak) of a road taken down into a cutting under a low bridge.
  cuttingGrade: 0.07,
  // The grade of the road leading onto a bridge is fitted over this stretch (m from its end).
  approachFit: [8, 24],
  noKerbWayTypes: new Set(["motorway", "motorway_link", "construction", "raceway"]),
  unpavedSurfaces: new Set([
    "unpaved", "gravel", "fine_gravel", "compacted", "ground", "dirt", "earth", "grass", "mud", "sand", "pebblestone",
  ]),
  /** Land use where detached houses do not get fenced gardens. */
  noPlotAreaKinds: new Set([
    "commercial", "industrial", "retail", "education", "religious", "cemetery", "parking", "park", "forest",
    "playground", "recreation", "plaza", "construction", "water", "wetland",
  ]),
  /** Open areas a garden fence never runs through. */
  noFenceAreaKinds: new Set(["park", "parking", "forest", "playground", "cemetery", "plaza", "recreation"]),
  picketColors: [0x7a5a3c, 0x9a7b55, 0x5f4a36, 0xd9d5c8, 0x8c6f4e],
  panelColors: [0x3a3d40, 0x3e5643, 0x55595c, 0x2f3134],
  fencePostColors: [0x8f5a44, 0xa19d94, 0x7f6f62],
  // Chain-link mesh: galvanised steel or (most garden fences) green or anthracite PVC coating.
  fenceMeshColors: { galvanised: 0xffffff, green: 0x3d5a3a, anthracite: 0x3a3d40 },
  // Paving of garden paths and landings (kostka): grey, red, ochre and charcoal mixes.
  gardenPavingColors: [0xc9c4ba, 0xb98f7c, 0xcdb48c, 0x8f8e8a, 0xbdb3a3],
  // How wide the strip round a house is (m) and what covers it.
  apronWidth: 0.6,
  walkableWayTypes: new Set([
    "footway",
    "pedestrian",
    "cycleway",
    "path",
    "track",
    "bridleway",
    "platform",
  ]),
  // Country roads: ditches along kerbless edges and guide posts (U-1a) beside them.
  countryRoadTypes: new Set(["primary", "secondary", "tertiary", "unclassified", "residential", "primary_link", "secondary_link", "tertiary_link"]),
  ditchAreaKinds: new Set(["farmland", "grass", "forest", "wetland", "orchard"]),
  ditch: { inner: 0.9, centre: 1.9, outer: 2.9, depth: 0.5 },
  guidePostSpacing: 50,
  openLandscapeAreaKinds: new Set([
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
  ]),
  /** Bridge decks (m): half widths, slab depths, clearance left under them (usual / least) and steepest crest grades. */
  bridgeDecks: {
    railHalfWidth: 2, minHalfWidth: 0.9, pathWidth: 1.8, roadWidth: 4,
    slab: { rail: 1.2, major: 1.4, path: 0.6, road: 0.9 },
    clearance: { rail: [6, 4.8], water: [1, 1], track: [3.5, 3], path: [2.6, 2.3], road: [4.7, 3.4] },
    maxGrade: { rail: 0.03, path: 0.12, road: 0.08 },
  },
});

const TREE_MODEL_URLS = {
  oak: new URL("../models/trees/tree.glb", import.meta.url).href,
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

const ROAD_STYLES = WORLD.roadStyles;

const AREA_COLORS = WORLD.areaColors;

const GRASSY_AREA_KINDS = WORLD.grassyAreaKinds;

const LAWN_TINTS = WORLD.lawnTints;

const RURAL_AREA_KINDS = WORLD.ruralAreaKinds;
const WILD_GRASS_BY_KIND = WORLD.wildGrassByKind;
const TEXTURED_AREA_KINDS = WORLD.texturedAreaKinds;
const AREA_TEXTURES = WORLD.areaTextures;

const AREA_RANKS = WORLD.areaRanks;

const PAVED_SURFACES = WORLD.pavedSurfaces;
const NO_WINDOW_KINDS = WORLD.noWindowKinds;
const RESIDENTIAL_KINDS = WORLD.residentialKinds;
const HOUSE_KINDS = WORLD.houseKinds;
const SHED_KINDS = WORLD.shedKinds;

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

/** Stencil value written by the tiles' ground; the coarse base ground draws only elsewhere. */
export const TILE_GROUND_STENCIL = 1;

/** Makes a tile's ground (mesh named "tileGround") mark the stencil buffer where it is drawn. */
export function markTileGround(material) {
  Object.assign(material, {
    stencilWrite: true,
    stencilRef: TILE_GROUND_STENCIL,
    stencilFunc: THREE.AlwaysStencilFunc,
    stencilFail: THREE.KeepStencilOp,
    stencilZFail: THREE.KeepStencilOp,
    stencilZPass: THREE.ReplaceStencilOp,
  });
}

export function makeGroundLayer(mesh, order) {
  mesh.userData.groundLayer = true;
  for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
    // Painted in order without writing depth; the test is against the terrain depth only.
    material.depthTest = true;
    material.depthWrite = false;
    material.polygonOffset = false;
  }
  mesh.renderOrder = order;
  mesh.castShadow = false;
  return mesh;
}

/**
 * Turns a material into water (shader `water` in materialShaders.js): a smooth dielectric
 * that reflects the sky's environment map; colour, waves and ice come from the shader.
 * `flow` marks river ribbons whose uv runs along the flow.
 */
export function makeWaterMaterial(material, flow = false) {
  material.color.set(0xffffff);
  material.roughness = 0.05;
  material.metalness = 0;
  material.userData.shader = "water";
  material.userData.shaderParams = flow ? { flow: true } : null;
  return material;
}

const WORLD_RENDER_CHUNK_SIZE = 512;
// Base ground chunks: 16 × 16 cells of the 64 m grid, about 1 km (4 × 4 tiles), 512 triangles.
const BASE_GROUND_CHUNK_CELLS = 16;
const DRAPE_MAX_STEP = WORLD.drapeMaxStep;
// Cell (m) of the way grid that fades the ground micro-relief out near ways.
const RELIEF_CELL = 32;
const DRAPE_TOLERANCE = WORLD.drapeTolerance;

const ROAD_SURFACES = WORLD.roadSurfaceColors;

const NON_DRIVEABLE_WAY_TYPES = WORLD.nonDriveableWayTypes;

const DEFAULT_SPEED_LIMITS = WORLD.defaultSpeedLimits;

/** Carriageway surface height and the grid the road field is sampled on (m). */
const ROAD_SURFACE_Y = 0.10;
// Kerb top and raised sidewalks above the carriageway (m): a low, 8 cm step.
const KERB_HEIGHT = 0.05;
const BRIDGE = WORLD.bridge;

/** Half width of a bridge deck: the carriageway, path or track bed it carries. */
export function bridgeHalfWidth(way, isRail = false) {
  const deck = WORLD.bridgeDecks;
  if (isRail) return deck.railHalfWidth;
  return Math.max(deck.minHalfWidth, (way.width ?? (NON_DRIVEABLE_WAY_TYPES.has(way.type) ? deck.pathWidth : deck.roadWidth)) / 2);
}

const MAJOR_BRIDGE_ROADS = WORLD.majorBridgeRoads;

/** Depth (m) of a bridge slab below its deck: deeper for viaducts of major roads. */
export function bridgeSlab(way, isRail = false) {
  const slab = WORLD.bridgeDecks.slab;
  if (isRail) return slab.rail;
  if (MAJOR_BRIDGE_ROADS.has(way.type)) return slab.major;
  return NON_DRIVEABLE_WAY_TYPES.has(way.type) ? slab.path : slab.road;
}

/**
 * Clearance (m) a bridge leaves above a way of this kind passing beneath it: the usual one,
 * or (`least`) the least a game vehicle (or a walker, a train) needs, below which the way
 * beneath is taken down rather than the bridge left touching it.
 */
function clearanceUnder(way, kind, least = false) {
  const clearance = WORLD.bridgeDecks.clearance;
  const pick = ([usual, minimum]) => (least ? minimum : usual);
  if (kind === "rail") return pick(clearance.rail);
  if (kind === "water") return pick(clearance.water);
  if (NON_DRIVEABLE_WAY_TYPES.has(way.type)) return pick(way.type === "track" ? clearance.track : clearance.path);
  return pick(clearance.road);
}

/** Steepest grade a deck's crest may give: railways climb little, paths and steps much. */
function deckMaxGrade(way, isRail) {
  const grade = WORLD.bridgeDecks.maxGrade;
  if (isRail) return grade.rail;
  return NON_DRIVEABLE_WAY_TYPES.has(way.type) ? grade.path : grade.road;
}

/** Level of a way: 0 on the ground, the OSM layer (at least 1) for bridges. */
export function wayLevel(way) {
  if (!way?.bridge) return 0;
  return Math.max(1, Math.round(Number(way.layer)) || 1);
}

const APPROACH_FIT = WORLD.approachFit;

function segmentCrossing(a, b, c, d) {
  const rx = b.x - a.x;
  const rz = b.z - a.z;
  const sx = d.x - c.x;
  const sz = d.z - c.z;
  const denominator = rx * sz - rz * sx;
  if (Math.abs(denominator) < 1e-9) return null;
  const t = ((c.x - a.x) * sz - (c.z - a.z) * sx) / denominator;
  const u = ((c.x - a.x) * rz - (c.z - a.z) * rx) / denominator;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : null;
}
const ROAD_GRID_STEP = 0.5;
const NO_KERB_WAY_TYPES = WORLD.noKerbWayTypes;
const UNPAVED_SURFACES = WORLD.unpavedSurfaces;

const NO_PLOT_AREA_KINDS = WORLD.noPlotAreaKinds;
const NO_FENCE_AREA_KINDS = WORLD.noFenceAreaKinds;
const PICKET_COLORS = WORLD.picketColors;
const PANEL_COLORS = WORLD.panelColors;
const FENCE_POST_COLORS = WORLD.fencePostColors;
const FENCE_MESH_COLORS = WORLD.fenceMeshColors;
const GARDEN_PAVING_COLORS = WORLD.gardenPavingColors;
/** Parameter interval [t0, t1] of segment a→b inside a rectangle, or null. */
function clipSegmentToRect(a, b, rect) {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  for (const [p, q] of [[-dx, a.x - rect.minX], [dx, rect.maxX - a.x], [-dz, a.z - rect.minZ], [dz, rect.maxZ - a.z]]) {
    if (Math.abs(p) < 1e-12) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) t0 = Math.max(t0, r);
    else t1 = Math.min(t1, r);
  }
  return t0 < t1 ? [t0, t1] : null;
}

const WALKABLE_WAY_TYPES = WORLD.walkableWayTypes;

const COUNTRY_ROAD_TYPES = WORLD.countryRoadTypes;
const WATER_AREA_KINDS = new Set(["water"]);
const DITCH_AREA_KINDS = WORLD.ditchAreaKinds;
const DITCH = WORLD.ditch;
const OPEN_LANDSCAPE_AREA_KINDS = WORLD.openLandscapeAreaKinds;

const IDENTITY_MATRIX = new THREE.Matrix4();

/**
 * Splits triangles until no horizontal edge is longer than `maxLength`, interpolating every
 * attribute, so flat geometry can follow the terrain. Returns the geometry itself when nothing
 * needs splitting (or it has material groups).
 */
/**
 * Splits triangles (longest edge first) until no edge is longer than `maxLength` (horizontal).
 * With `heightOf`, an edge between `minLength` and `maxLength` is split only where the terrain
 * under it strays more than `tolerance` from a straight line between its ends (flat ground
 * keeps long triangles). The decision depends only on the edge itself, so triangles sharing an
 * edge split it at the same points and no cracks open between them.
 */
export function tessellateGeometry(geometry, maxLength, { heightOf = null, minLength = 0, tolerance = 0 } = {}) {
  if (geometry.groups.length > 1) return geometry;
  const source = geometry.index ? geometry.toNonIndexed() : geometry;
  const positions = source.attributes.position.array;
  const limit = maxLength * maxLength;
  const minimum = minLength * minLength;
  // Whether the edge (ax, az)–(bx, bz) has to be split.
  const splits = (ax, az, bx, bz) => {
    const lengthSquared = (bx - ax) ** 2 + (bz - az) ** 2;
    if (lengthSquared > limit) return true;
    if (!heightOf || lengthSquared <= minimum) return false;
    const ha = heightOf(ax, az);
    const hb = heightOf(bx, bz);
    for (const t of [0.25, 0.5, 0.75]) {
      const h = heightOf(ax + (bx - ax) * t, az + (bz - az) * t);
      if (Math.abs(h - (ha + (hb - ha) * t)) > tolerance) return true;
    }
    return false;
  };
  const long = (i, j) => splits(positions[i * 3], positions[i * 3 + 2], positions[j * 3], positions[j * 3 + 2]);
  let needed = false;
  for (let index = 0; index < source.attributes.position.count && !needed; index += 3) {
    needed = long(index, index + 1) || long(index + 1, index + 2) || long(index + 2, index);
  }
  if (!needed) return geometry;
  const names = Object.keys(source.attributes);
  const attributes = names.map((name) => source.attributes[name]);
  const output = names.map(() => []);
  const vertex = (index) => attributes.map((attribute) => {
    const size = attribute.itemSize;
    return Array.from(attribute.array.subarray(index * size, index * size + size));
  });
  const mid = (a, b) => a.map((values, k) => values.map((value, c) => (value + b[k][c]) / 2));
  // Squared length of an edge that has to be split, otherwise -1.
  const splitLength = (a, b) => (splits(a[0][0], a[0][2], b[0][0], b[0][2])
    ? (a[0][0] - b[0][0]) ** 2 + (a[0][2] - b[0][2]) ** 2
    : -1);
  const emit = (a, b, c, depth) => {
    const ab = splitLength(a, b);
    const bc = splitLength(b, c);
    const ca = splitLength(c, a);
    const longest = Math.max(ab, bc, ca);
    if (longest < 0 || depth > 12) {
      for (const v of [a, b, c]) v.forEach((values, k) => output[k].push(...values));
      return;
    }
    if (longest === ab) {
      const m = mid(a, b);
      emit(a, m, c, depth + 1);
      emit(m, b, c, depth + 1);
    } else if (longest === bc) {
      const m = mid(b, c);
      emit(a, b, m, depth + 1);
      emit(a, m, c, depth + 1);
    } else {
      const m = mid(c, a);
      emit(a, b, m, depth + 1);
      emit(m, b, c, depth + 1);
    }
  };
  for (let index = 0; index < source.attributes.position.count; index += 3) {
    emit(vertex(index), vertex(index + 1), vertex(index + 2), 0);
  }
  const result = new THREE.BufferGeometry();
  names.forEach((name, k) => {
    const attribute = attributes[k];
    const Type = attribute.array.constructor;
    result.setAttribute(name, new THREE.BufferAttribute(new Type(output[k]), attribute.itemSize, attribute.normalized));
  });
  result.userData = { ...geometry.userData };
  return result;
}

function normalize2(x, z) {
  const length = Math.hypot(x, z);
  return length > 1e-9 ? { x: x / length, z: z / length } : { x: 0, z: 0 };
}

function deterministicUnit(seed) {
  const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
}

function chunkKeyFor(x, z) {
  return `${Math.floor(x / WORLD_RENDER_CHUNK_SIZE)}:${Math.floor(z / WORLD_RENDER_CHUNK_SIZE)}`;
}

/** Crop of a field (stable per polygon) and its row direction along the longest edge. */
export function fieldCrop(outline) {
  let longest = 0;
  let dirX = 1;
  let dirZ = 0;
  let seed = 0;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % outline.length];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    seed += a.x * 0.0131 + a.z * 0.0173;
    if (length > longest) {
      longest = length;
      dirX = (b.x - a.x) / length;
      dirZ = (b.z - a.z) / length;
    }
  }
  const unit = deterministicUnit(seed);
  // Cereal, rapeseed, maize, root crops / ploughland, hay meadow.
  const weights = [0.32, 0.14, 0.2, 0.14, 0.2];
  let crop = 0;
  for (let sum = weights[0]; crop < weights.length - 1 && unit > sum; sum += weights[++crop]);
  return { crop, dirX, dirZ, seed: deterministicUnit(seed + 7.3) };
}

/**
 * Quads along a polygon's edges, `width` towards its inside (negative: outside), mitred at the
 * corners. Only edges whose midpoint passes `keep` are returned: [[outer a, outer b, inner b, inner a]].
 */
export function polygonEdgeStrip(outline, width, keep = () => true) {
  const count = outline.length;
  if (count < 3) return [];
  let area = 0;
  for (let i = 0; i < count; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % count];
    area += a.x * b.z - b.x * a.z;
  }
  // Left of an edge (dz, -dx) points inside when the ring winds clockwise in (x, z).
  const inward = (area < 0 ? 1 : -1) * Math.sign(width);
  const distance = Math.abs(width);
  const normals = outline.map((a, i) => {
    const b = outline[(i + 1) % count];
    const d = normalize2(b.x - a.x, b.z - a.z);
    return { x: d.z * inward, z: -d.x * inward };
  });
  const inner = outline.map((point, i) => {
    const n0 = normals[(i - 1 + count) % count];
    const n1 = normals[i];
    const mitre = normalize2(n0.x + n1.x, n0.z + n1.z);
    const cos = Math.max(0.5, mitre.x * n1.x + mitre.z * n1.z);
    return { x: point.x + (mitre.x * distance) / cos, z: point.z + (mitre.z * distance) / cos };
  });
  const quads = [];
  for (let i = 0; i < count; i++) {
    const j = (i + 1) % count;
    const a = outline[i];
    const b = outline[j];
    if (Math.hypot(b.x - a.x, b.z - a.z) < 0.5) continue;
    if (!keep((a.x + b.x) / 2, (a.z + b.z) / 2)) continue;
    quads.push([a, b, inner[j], inner[i]]);
  }
  return quads;
}

/**
 * Quads of a strip `width` wide along a polyline (garden paths); each leg runs on by half the
 * width at its ends, so bends are covered.
 */
export function pathQuads(points, halfWidth) {
  const quads = [];
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1];
    const b = points[index];
    const d = normalize2(b.x - a.x, b.z - a.z);
    if (d.x === 0 && d.z === 0) continue;
    const startExtra = index > 1 ? halfWidth : 0;
    const endExtra = index < points.length - 1 ? halfWidth : 0;
    const from = { x: a.x - d.x * startExtra, z: a.z - d.z * startExtra };
    const to = { x: b.x + d.x * endExtra, z: b.z + d.z * endExtra };
    const n = { x: -d.z * halfWidth, z: d.x * halfWidth };
    quads.push([
      { x: from.x + n.x, z: from.z + n.z }, { x: to.x + n.x, z: to.z + n.z },
      { x: to.x - n.x, z: to.z - n.z }, { x: from.x - n.x, z: from.z - n.z },
    ]);
  }
  return quads;
}

/** Flat ground geometry from strip quads; with `fade` the inner side gets alpha 0. */
function stripGeometry(quads, fade = false) {
  const positions = [];
  const uvs = [];
  const colors = [];
  for (const quad of quads) {
    // Wound to face up whichever way the strip runs: a double-sided material flips the normal
    // of a back face, and a strip seen from behind came out black.
    const [a, b, c] = quad;
    const up = (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z) > 0;
    for (const index of up ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]) {
      const point = quad[index];
      positions.push(point.x, 0.02, point.z);
      uvs.push(point.x, point.z);
      if (fade) colors.push(1, 1, 1, index < 2 ? 0.85 : 0);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(new Float32Array(positions.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  if (fade) geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 4));
  return geometry;
}

/**
 * Land-use fringe strip (see addFringe in materialShaders.js) matching a ShapeGeometry laid
 * flat by addAreas: indexed, normals down and faces wound to face down (the double-sided
 * material flips both), uv = (x, z), `fringe` 0 on the polygon's edge and 1 on the far side.
 */
export function fringeStripGeometry(quads, y = 0.018) {
  const positions = [];
  const uvs = [];
  const fringe = [];
  const indices = [];
  for (const quad of quads) {
    const base = positions.length / 3;
    quad.forEach((point, index) => {
      positions.push(point.x, y, point.z);
      uvs.push(point.x, point.z);
      fringe.push(index < 2 ? 0 : 1);
    });
    const [a, b, c] = quad;
    const up = (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z) > 0;
    indices.push(...(up ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3]).map((index) => base + index));
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(new Float32Array(positions.length).map((_, i) => (i % 3 === 1 ? -1 : 0)), 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute("fringe", new THREE.Float32BufferAttribute(fringe, 1));
  geometry.setIndex(indices);
  return geometry;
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

/** Points every `step` metres along a polyline (ends kept); each carries the nearer vertex's way. */
function resamplePolyline(points, step) {
  const result = [];
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1];
    const b = points[index];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    const count = Math.max(1, Math.ceil(length / step));
    for (let k = 0; k < count; k++) {
      const t = k / count;
      result.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, way: t < 0.5 ? a.way : b.way });
    }
  }
  if (points.length) result.push(points.at(-1));
  return result;
}

/**
 * Guide post U-1a (1.1 m): white trapezoid section, black band near the top and a reflector on
 * the face pointing +z (red for the right roadside, two white ones for the left).
 */
function guidePostGeometry(right) {
  const colored = (geometry, rgb) => {
    const colors = new Float32Array(geometry.attributes.position.count * 3);
    for (let i = 0; i < colors.length; i += 3) colors.set(rgb, i);
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    return geometry.toNonIndexed();
  };
  const white = [0.92, 0.92, 0.9];
  const black = [0.03, 0.03, 0.03];
  const parts = [
    colored(new THREE.BoxGeometry(0.12, 0.84, 0.1).translate(0, 0.42, 0), white),
    colored(new THREE.BoxGeometry(0.122, 0.2, 0.102).translate(0, 0.94, 0), black),
    colored(new THREE.BoxGeometry(0.12, 0.06, 0.1).translate(0, 1.07, 0), white),
  ];
  if (right) {
    parts.push(colored(new THREE.BoxGeometry(0.05, 0.12, 0.01).translate(0, 0.94, 0.055), [0.85, 0.08, 0.04]));
  } else {
    for (const y of [0.9, 0.98]) parts.push(colored(new THREE.BoxGeometry(0.045, 0.045, 0.01).translate(0, y, 0.055), [1, 1, 1]));
  }
  for (const part of parts) part.deleteAttribute("uv");
  return mergeGeometries(parts, false);
}

/** A standard material drawn as concrete or stone by the "concrete" shader (world-space grain, no UVs needed). */
function concreteMaterial(parameters) {
  const material = new THREE.MeshStandardMaterial(parameters);
  material.userData.shader = "concrete";
  return material;
}

/** Smooth value noise in [0, 1] with unit cell size. */
export function valueNoise2(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const corner = (cx, cz) => deterministicUnit(cx * 157.31 + cz * 311.7 + 0.5);
  const top = corner(ix, iz) + (corner(ix + 1, iz) - corner(ix, iz)) * ux;
  const bottom = corner(ix, iz + 1) + (corner(ix + 1, iz + 1) - corner(ix, iz + 1)) * ux;
  return top + (bottom - top) * uz;
}

/**
 * Domain warp for natural land-use edges: a smooth offset field (value noise of ~22 m and
 * ~7 m), each component within ±1 per unit amplitude. Its gradient stays well below 1 for the
 * amplitudes used, so warped rings never fold over, and since it depends on the position only,
 * an edge shared by two pieces (e.g. across a tile border) is warped the same in both.
 */
export function edgeWarpOffset(x, z) {
  return {
    x: (valueNoise2(x / 22 + 3.1, z / 22 - 7.7) - 0.5) * 1.5 + (valueNoise2(x / 7 - 11.3, z / 7 + 5.9) - 0.5) * 0.5,
    z: (valueNoise2(x / 22 - 13.4, z / 22 + 2.6) - 0.5) * 1.5 + (valueNoise2(x / 7 + 8.2, z / 7 - 4.4) - 0.5) * 0.5,
  };
}

/**
 * A ring of {x, z} subdivided every ~`step` m and pushed by edgeWarpOffset × `amplitude`
 * (open ring: a closing duplicate is dropped). Each edge is split at equal fractions, so the
 * same edge walked either way gets the same points.
 */
export function warpRing(ring, amplitude, step = 3.5) {
  if (!(amplitude > 0) || ring.length < 3) return ring;
  const last = ring.at(-1);
  const points = ring.length > 3 && ring[0].x === last.x && ring[0].z === last.z ? ring.slice(0, -1) : ring;
  const result = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const parts = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / step));
    for (let k = 0; k < parts; k++) {
      const x = a.x + ((b.x - a.x) * k) / parts;
      const z = a.z + ((b.z - a.z) * k) / parts;
      const offset = edgeWarpOffset(x, z);
      result.push({ x: x + offset.x * amplitude, z: z + offset.z * amplitude });
    }
  }
  return result;
}

/** Glades inside larger forests (noise blobs of ~40–80 m). */
function isForestClearing(x, z) {
  return valueNoise2(x * 0.012 + 5.3, z * 0.012 - 2.1) > 0.76;
}

function smoothstep(edge0, edge1, value) {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Distance from a point to the edges of a ring of {x, z} points. */
function distanceToRing(x, z, points) {
  let best = Infinity;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    best = Math.min(best, distanceToSegmentSquared(x, z, points[j], points[i]));
  }
  return Math.sqrt(best);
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
        if (TREE_URL_SET.has(url)) {
          child.material.userData.shader = "treeWind";
          // Oaks change colour and drop leaves; pines stay green.
          child.material.userData.shaderParams = { deciduous: url === TREE_MODEL_URLS.oak };
        }
        parts.push({ geometry, material: child.material });
      });
      if (parts.length === 0) throw new Error(`Model 3D nie zawiera siatek: ${url}`);
      return parts;
    })());
    modelPartsCache.get(url).catch(() => modelPartsCache.delete(url));
  }
  return modelPartsCache.get(url);
}

/**
 * Reverses the winding of the triangles of a geometry (all of them, or those `which` picks
 * from their face normal) and recomputes the normals. Returns the non-indexed geometry.
 */
function reverseTriangles(geometry, which = () => true) {
  const part = geometry.index ? geometry.toNonIndexed() : geometry;
  if (part !== geometry) geometry.dispose();
  const position = part.attributes.position;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let index = 0; index + 2 < position.count; index += 3) {
    a.fromBufferAttribute(position, index);
    b.fromBufferAttribute(position, index + 1);
    c.fromBufferAttribute(position, index + 2);
    const normal = b.sub(a).cross(c.sub(a));
    if (!which(normal)) continue;
    for (const attribute of Object.values(part.attributes)) {
      const size = attribute.itemSize;
      const array = attribute.array;
      for (let k = 0; k < size; k++) {
        const first = array[(index + 1) * size + k];
        array[(index + 1) * size + k] = array[(index + 2) * size + k];
        array[(index + 2) * size + k] = first;
      }
    }
  }
  part.deleteAttribute("normal");
  part.computeVertexNormals();
  return part;
}

/** Underside of a roof: the same triangles facing the other way. */
function flipBuildingTriangles(geometry) {
  return reverseTriangles(geometry);
}

/** Turns every triangle of a horizontal surface to face up (front faces only are drawn). */
function orientBuildingTrianglesUp(geometry) {
  return reverseTriangles(geometry, (normal) => normal.y < 0);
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
    this.terrain = FLAT_TERRAIN;
  }

  /** Ground height (m) at (x, z): the terrain model, 0 when the world is flat. */
  heightAt(x, z) {
    return this.terrain.heightAt(x, z);
  }

  /** The terrain model plus the micro-relief of natural ground (reliefAt). */
  groundHeight(x, z) {
    return this.terrain.heightAt(x, z) + this.reliefAt(x, z);
  }

  /**
   * Micro-relief (m) at (x, z): groundRelief (terrain.js) faded out near ways, railways and
   * waterways, so carriageways, pavements, paths and their verges keep the smooth model.
   */
  reliefAt(x, z) {
    if (this.terrain.flat || !this.reliefGrid) return 0;
    const raw = groundRelief(x, z);
    if (raw === 0) return 0;
    const cell = this.reliefGrid.get(`${Math.floor(x / RELIEF_CELL)}:${Math.floor(z / RELIEF_CELL)}`);
    if (!cell) return raw;
    for (const area of cell.areas) {
      if (x >= area.minX && x <= area.maxX && z >= area.minZ && z <= area.maxZ && pointInPolygon(x, z, area.points)) return 0;
    }
    let gap = Infinity;
    for (const segment of cell.segments) {
      const dx = segment.bx - segment.ax;
      const dz = segment.bz - segment.az;
      const lengthSquared = dx * dx + dz * dz;
      const t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((x - segment.ax) * dx + (z - segment.az) * dz) / lengthSquared)) : 0;
      const d = Math.hypot(x - segment.ax - dx * t, z - segment.az - dz * t) - segment.half;
      if (d < gap) gap = d;
    }
    const fade = Math.max(0, Math.min(1, (gap - RELIEF.clearance) / Math.max(RELIEF.fade, 1e-3)));
    return raw * fade * fade * (3 - 2 * fade);
  }

  /**
   * Spatial grid for reliefAt (global data, so tiles agree): every way, railway and waterway
   * segment, and the outlines of paved land use (RELIEF.smoothAreaKinds) with their edges.
   */
  buildReliefMask() {
    const grid = new Map();
    const reach = RELIEF.clearance + RELIEF.fade;
    const cellsOf = (minX, maxX, minZ, maxZ) => {
      const keys = [];
      for (let cx = Math.floor(minX / RELIEF_CELL); cx <= Math.floor(maxX / RELIEF_CELL); cx++) {
        for (let cz = Math.floor(minZ / RELIEF_CELL); cz <= Math.floor(maxZ / RELIEF_CELL); cz++) {
          const key = `${cx}:${cz}`;
          if (!grid.has(key)) grid.set(key, { segments: [], areas: [] });
          keys.push(grid.get(key));
        }
      }
      return keys;
    };
    const lines = [...(this.mapWays ?? []), ...(this.mapRailways ?? []), ...(this.mapWaterways ?? [])]
      .filter((line) => !line.tunnel && line.points?.length > 1)
      .map((line) => ({ points: line.points.map((point) => this.geoToLocal(point.lon, point.lat)), half: (Number(line.width) || 4) / 2 }));
    for (const area of this.mapAreas ?? []) {
      if (!RELIEF.smoothAreaKinds.has(area.kind) || !(area.points?.length > 3)) continue;
      const points = area.points.map((point) => this.geoToLocal(point.lon, point.lat));
      const xs = points.map((point) => point.x);
      const zs = points.map((point) => point.z);
      const outline = { points, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
      for (const cell of cellsOf(outline.minX, outline.maxX, outline.minZ, outline.maxZ)) cell.areas.push(outline);
      lines.push({ points: [...points, points[0]], half: 0 });
    }
    for (const { points, half } of lines) {
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1];
        const b = points[index];
        const segment = { ax: a.x, az: a.z, bx: b.x, bz: b.z, half };
        const grow = half + reach;
        const cells = cellsOf(Math.min(a.x, b.x) - grow, Math.max(a.x, b.x) + grow, Math.min(a.z, b.z) - grow, Math.max(a.z, b.z) + grow);
        for (const cell of cells) cell.segments.push(segment);
      }
    }
    this.reliefGrid = grid;
  }

  /**
   * Height of what stands at (x, z): a bridge deck when (x, z) is on the carriageway of a
   * bridge and not beside a road beneath it, the ground otherwise. With `nearY` (e.g. a car's
   * height) it is the highest surface there (ground or a deck of any level) not above
   * nearY + `step`, so a car on a deck follows the deck and one beneath it the road.
   */
  surfaceHeight(x, z, nearY = null, step = 1.5) {
    const terrain = this.terrain;
    if (terrain.flat) return 0;
    if (nearY !== null && Number.isFinite(nearY)) {
      let best = this.groundHeight(x, z);
      for (const level of this.levelNetworks?.keys() ?? []) {
        if (level === 0) continue;
        const deck = terrain.bridgeHeightAt(x, z, level);
        if (deck !== null && deck <= nearY + step && deck > best) best = deck;
      }
      return best;
    }
    const sample = this.roadNetwork?.sample(x, z);
    const way = sample?.way;
    if (!way?.bridge || sample.distance > BRIDGE.cornice + 0.6) return this.groundHeight(x, z);
    const ground = this.levelNetworks?.get(0);
    if (ground && ground !== this.roadNetwork && ground.distance(x, z) < 3) return terrain.heightAt(x, z);
    return terrain.bridgeHeightAt(x, z, wayLevel(way)) ?? terrain.heightAt(x, z);
  }

  /** Uses `terrain` (see terrain.js) and lays bridge decks of roads, paths and railways over it. */
  setTerrain(terrain) {
    this.terrain = terrain;
    terrain.setBridges([]);
    terrain.setFills([]);
    this.groundNodeWays = null;
    if (this.openUnderpasses()) {
      this.buildWayGrids(this.mapWays);
      this.buildRoadNetwork(this.mapWays);
    }
    const fills = this.underpassFills();
    terrain.setFills(fills);
    const approaches = this.bridgeApproaches();
    const embankments = [...fills, ...[...approaches.values()].map((approach) => approach.fill)];
    terrain.setFills(embankments);
    const decks = this.bridgeDecks(approaches);
    terrain.setFills([...embankments, ...this.clearanceCuttings(decks)]);
    terrain.setBridges(decks);
    this.buildLevelNetworks();
  }

  /**
   * Where a road or railway crosses a tunnel way (an underpass beneath it) in a pit of the
   * terrain model: the model has every bridge removed, so the way above dips down to the
   * floor of the underpass there. Walking out from the crossing to where the ground rises
   * back (the pit's rim, within WORLD.underpassReach) gives the stretch that stood on the
   * structure. One entry per crossing: { tunnel, way, rail, from, to (distances along the way,
   * null without a pit), heightAlong, pointAt }.
   */
  underpassSpans() {
    if (this.terrain.flat) return [];
    const tunnels = [...(this.mapWays ?? []), ...(this.mapRailways ?? [])].filter((way) => way.tunnel && way.points.length >= 2);
    if (!tunnels.length) return [];
    const overs = [
      ...(this.mapWays ?? []).map((way) => ({ way, rail: false })),
      ...(this.mapRailways ?? []).map((way) => ({ way, rail: true })),
    ].filter(({ way }) => !way.tunnel && !way.bridge && way.points.length >= 2);
    const keyOf = (point) => `${point.lon.toFixed(7)},${point.lat.toFixed(7)}`;
    const spans = [];
    for (const tunnel of tunnels) {
      const under = this.localFeature(tunnel).points;
      const tunnelNodes = new Set(tunnel.points.map(keyOf));
      for (const { way, rail } of overs) {
        // Ways joining the tunnel at its nodes lead into it, they do not pass over it.
        if (way.points.some((point) => tunnelNodes.has(keyOf(point)))) continue;
        const points = this.localFeature(way).points;
        const lengths = [0];
        for (let index = 1; index < points.length; index++) {
          lengths.push(lengths[index - 1] + Math.hypot(points[index].x - points[index - 1].x, points[index].z - points[index - 1].z));
        }
        const total = lengths.at(-1);
        const pointAt = (distance) => {
          distance = Math.max(0, Math.min(total, distance));
          let index = 1;
          while (index < points.length - 1 && lengths[index] < distance) index++;
          const span = lengths[index] - lengths[index - 1] || 1;
          const t = (distance - lengths[index - 1]) / span;
          const a = points[index - 1];
          const b = points[index];
          return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
        };
        const heightAlong = (distance) => {
          const point = pointAt(distance);
          return this.terrain.heightAt(point.x, point.z);
        };
        for (let index = 1; index < points.length; index++) {
          for (let k = 1; k < under.length; k++) {
            const t = segmentCrossing(points[index - 1], points[index], under[k - 1], under[k]);
            if (t === null) continue;
            const at = lengths[index - 1] + (lengths[index] - lengths[index - 1]) * t;
            const floor = heightAlong(at);
            const rim = (direction) => {
              for (let step = 1; step <= WORLD.underpassReach; step++) {
                const distance = at + direction * step;
                if (distance < 0 || distance > total) return null;
                if (heightAlong(distance) > floor + WORLD.underpassDepth) return distance + direction * 3;
              }
              return null;
            };
            const start = rim(-1);
            const end = rim(1);
            const pit = start !== null && end !== null;
            spans.push({
              tunnel, way, rail, total, heightAlong, pointAt,
              from: pit ? Math.max(0, start) : null,
              to: pit ? Math.min(total, end) : null,
            });
          }
        }
      }
    }
    return spans;
  }

  /**
   * Embankments to restore over underpasses that stay tunnels (see openUnderpasses): the
   * crown runs straight between the rims of the pit. No rim → no pit (the model already has
   * the embankment), nothing to restore.
   */
  underpassFills() {
    const fills = [];
    for (const { way, rail, from, to, heightAlong, pointAt } of this.underpassSpans()) {
      if (from === null) continue;
      const startHeight = heightAlong(from);
      const endHeight = heightAlong(to);
      const fillPoints = [];
      const heights = [];
      const steps = Math.max(1, Math.ceil((to - from) / 2));
      for (let step = 0; step <= steps; step++) {
        const u = step / steps;
        fillPoints.push(pointAt(from + (to - from) * u));
        heights.push(startHeight + (endHeight - startHeight) * u);
      }
      fills.push({ points: fillPoints, heights, halfWidth: bridgeHalfWidth(way, rail) + 1, way });
    }
    return fills;
  }

  /**
   * Short tunnels are underpasses: a road, path or railway passing under an embankment. The
   * terrain model shows them open (bridges removed), so instead of burying the way under a
   * restored embankment, the stretch of each way above (the pit, see underpassSpans) becomes
   * a bridge of its own and the tunnel an ordinary way beneath it: it is drawn and can be
   * driven through. Only when some way over the tunnel crosses it in a pit. Returns whether
   * anything changed (the way lists are replaced, the indices have to be rebuilt).
   */
  openUnderpasses() {
    if (this.terrain.flat) return false;
    const spans = this.underpassSpans();
    if (!spans.length) return false;
    const byTunnel = new Map();
    for (const span of spans) {
      if (!byTunnel.has(span.tunnel)) byTunnel.set(span.tunnel, []);
      byTunnel.get(span.tunnel).push(span);
    }
    const opened = new Set();
    const cuts = new Map(); // way above → [[from, to], …]
    for (const [tunnel, list] of byTunnel) {
      const points = this.localFeature(tunnel).points;
      let length = 0;
      for (let index = 1; index < points.length; index++) length += Math.hypot(points[index].x - points[index - 1].x, points[index].z - points[index - 1].z);
      if (length > WORLD.underpassMaxLength || !list.some((span) => span.from !== null)) continue;
      opened.add(tunnel);
      for (const { way, from, to } of list) {
        // A way crossing without a pit runs at the level of the underpass (a path down into it).
        if (from === null) continue;
        if (!cuts.has(way)) cuts.set(way, []);
        cuts.get(way).push([from, to]);
      }
    }
    if (!opened.size) return false;
    const split = (way) => {
      const intervals = cuts.get(way).sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const [from, to] of intervals) {
        if (merged.length && from <= merged.at(-1)[1] + 2) merged.at(-1)[1] = Math.max(merged.at(-1)[1], to);
        else merged.push([from, to]);
      }
      const local = this.localFeature(way).points;
      const lengths = [0];
      for (let index = 1; index < local.length; index++) {
        lengths.push(lengths[index - 1] + Math.hypot(local[index].x - local[index - 1].x, local[index].z - local[index - 1].z));
      }
      const total = lengths.at(-1);
      // Node at a distance along the way: an existing one within 0.5 m, else a new one.
      const nodeAt = (distance) => {
        for (let index = 0; index < local.length; index++) {
          if (Math.abs(lengths[index] - distance) < 0.5) return { node: way.points[index], index, fresh: false };
        }
        let index = 1;
        while (index < local.length - 1 && lengths[index] < distance) index++;
        const t = (distance - lengths[index - 1]) / (lengths[index] - lengths[index - 1] || 1);
        const a = way.points[index - 1];
        const b = way.points[index];
        return { node: { lon: a.lon + (b.lon - a.lon) * t, lat: a.lat + (b.lat - a.lat) * t }, index, fresh: true };
      };
      // Breaks: [distance, node, insert-before index] in order along the way.
      const breaks = [];
      for (const [from, to] of merged) {
        for (const distance of [from, to]) {
          if (distance > 0.5 && distance < total - 0.5) breaks.push({ distance, ...nodeAt(distance) });
          else breaks.push({ distance: distance <= 0.5 ? 0 : total, node: distance <= 0.5 ? way.points[0] : way.points.at(-1), index: distance <= 0.5 ? 0 : local.length - 1, fresh: false });
        }
      }
      const pieces = [];
      let current = [way.points[0]];
      let onBridge = false;
      let next = 0;
      const close = () => {
        if (current.length >= 2) {
          const piece = { ...way, points: current };
          if (onBridge) Object.assign(piece, { bridge: true, layer: 1 });
          if (way.id !== undefined) piece.id = way.id + pieces.length * 0.01;
          pieces.push(piece);
        }
      };
      for (let index = 1; index <= way.points.length; index++) {
        // Breaks lying before node `index` (or on it).
        while (next < breaks.length && (index === way.points.length || breaks[next].distance <= lengths[index] + 1e-6)) {
          const { node } = breaks[next];
          if (current.at(-1) !== node) current.push(node);
          close();
          current = [node];
          onBridge = !onBridge;
          next++;
        }
        if (index < way.points.length && current.at(-1) !== way.points[index]) current.push(way.points[index]);
      }
      close();
      return pieces;
    };
    const replace = (list) => list.flatMap((way) => {
      if (opened.has(way)) {
        const open = { ...way, tunnel: false };
        delete open.layer;
        return [open];
      }
      return cuts.has(way) ? split(way) : [way];
    });
    this.mapWays = replace(this.mapWays ?? []);
    this.mapRailways = replace(this.mapRailways ?? []);
    return true;
  }

  /**
   * Cuttings where a bridge could not clear what passes beneath it (bridgeDecks: `deficits`):
   * the data leave the deck too low, usually because the way beneath runs in a cutting the
   * terrain model is too coarse to show. That way is taken down by the missing height under
   * the deck and eases back to the ground along itself (and the ways it continues into) at a
   * gentle grade, with side slopes beside it.
   */
  clearanceCuttings(decks) {
    const cuttings = [];
    for (const deck of decks) {
      for (const deficit of deck.deficits ?? []) {
        const { way, kind, x, z, deckHalfWidth } = deficit;
        let depth = deficit.depth;
        const rail = kind === "rail";
        const plateau = deckHalfWidth * 1.5 + 3;
        const reach = plateau + (depth * 1.5) / WORLD.cuttingGrade;
        let back = this.groundPath(way, x, z, -1, reach);
        let ahead = this.groundPath(way, x, z, 1, reach);
        // Roads joining the way must meet it at their own height: the cutting has eased out
        // before the nearest junction, and is only as deep as that leaves room for.
        const room = Math.min(back.junction ?? Infinity, ahead.junction ?? Infinity) - 2;
        if (room < reach) {
          depth = Math.min(depth, ((room - plateau) * WORLD.cuttingGrade) / 1.5);
          if (depth < 0.4) continue;
          back = this.groundPath(way, x, z, -1, room);
          ahead = this.groundPath(way, x, z, 1, room);
        }
        const end = Math.min(reach, room);
        const line = [...back.reverse(), ...ahead.slice(1)];
        if (line.length < 2) continue;
        const crossing = back.length - 1;
        const distances = line.map(() => 0);
        for (let index = crossing + 1; index < line.length; index++) distances[index] = distances[index - 1] + Math.hypot(line[index].x - line[index - 1].x, line[index].z - line[index - 1].z);
        for (let index = crossing - 1; index >= 0; index--) distances[index] = distances[index + 1] + Math.hypot(line[index].x - line[index + 1].x, line[index].z - line[index + 1].z);
        const points = resamplePolyline(line, 2);
        // Distance from the crossing for each resampled point (nearest original vertex + offset).
        const fromCrossing = (point) => {
          let best = Infinity;
          for (let index = 1; index < line.length; index++) {
            const a = line[index - 1];
            const b = line[index];
            const dx = b.x - a.x;
            const dz = b.z - a.z;
            const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.z - a.z) * dz) / (dx * dx + dz * dz || 1)));
            if (Math.hypot(point.x - a.x - dx * t, point.z - a.z - dz * t) > 0.01) continue;
            best = Math.min(best, distances[index - 1] + (distances[index] - distances[index - 1]) * t);
          }
          return best;
        };
        const heights = points.map((point) => {
          const along = fromCrossing(point);
          const shape = 1 - smoothstep(plateau, end, Number.isFinite(along) ? along : end);
          return this.heightAt(point.x, point.z) - depth * shape;
        });
        cuttings.push({ points, heights, halfWidth: bridgeHalfWidth(way, rail) + 1, slope: Math.max(6, depth * 2), lower: true, way });
      }
    }
    return cuttings;
  }

  /**
   * Local points along `way` from its point nearest (x, z), in `direction` (±1 along its
   * nodes), for `length` metres: at its end it carries on into the ground way that continues
   * most nearly straight. Starts with the point at (x, z) itself.
   */
  groundPath(way, x, z, direction, length) {
    const keyOf = (point) => `${point.lon.toFixed(7)},${point.lat.toFixed(7)}`;
    if (!this.groundNodeWays) {
      this.groundNodeWays = new Map();
      for (const candidate of [...(this.mapWays ?? []), ...(this.mapRailways ?? [])]) {
        if (candidate.bridge || candidate.tunnel || candidate.points.length < 2) continue;
        candidate.points.forEach((point, index) => {
          const key = keyOf(point);
          if (!this.groundNodeWays.has(key)) this.groundNodeWays.set(key, []);
          this.groundNodeWays.get(key).push({ way: candidate, index });
        });
      }
    }
    // Start: the nearest point of the way.
    const local = this.localFeature(way).points;
    let best = null;
    for (let index = 1; index < local.length; index++) {
      const a = local[index - 1];
      const b = local[index];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1)));
      const distance = Math.hypot(x - a.x - dx * t, z - a.z - dz * t);
      if (!best || distance < best.distance) best = { distance, index, point: { x: a.x + dx * t, z: a.z + dz * t } };
    }
    const path = [best.point];
    let walked = 0;
    let current = way;
    let index = direction > 0 ? best.index : best.index - 1;
    const visited = new Set([way]);
    while (walked < length) {
      const points = this.localFeature(current).points;
      while (index >= 0 && index < points.length && walked < length) {
        const previous = path.at(-1);
        const step = Math.hypot(points[index].x - previous.x, points[index].z - previous.z);
        if (walked + step >= length) {
          const t = (length - walked) / (step || 1);
          path.push({ x: previous.x + (points[index].x - previous.x) * t, z: previous.z + (points[index].z - previous.z) * t });
          return path;
        }
        if (step > 1e-6) path.push(points[index]);
        walked += step;
        // A node shared with other ground ways (beyond the one carried on into) is a junction.
        if (path.junction === undefined) {
          const others = (this.groundNodeWays.get(keyOf(current.points[index])) ?? []).filter((entry) => entry.way !== current).length;
          const atEnd = index === 0 || index === points.length - 1;
          if (others > (atEnd ? 1 : 0)) path.junction = walked;
        }
        index += direction;
      }
      if (walked >= length || path.length < 2) break;
      // At the end of `current`: carry on into the straightest continuation.
      const end = current.points[direction > 0 ? current.points.length - 1 : 0];
      const incoming = { x: path.at(-1).x - path.at(-2).x, z: path.at(-1).z - path.at(-2).z };
      const incomingLength = Math.hypot(incoming.x, incoming.z) || 1;
      let next = null;
      for (const { way: candidate, index: at } of this.groundNodeWays.get(keyOf(end)) ?? []) {
        if (visited.has(candidate)) continue;
        const points = this.localFeature(candidate).points;
        for (const step of [-1, 1]) {
          const neighbour = points[at + step];
          if (!neighbour) continue;
          const dx = neighbour.x - points[at].x;
          const dz = neighbour.z - points[at].z;
          const dot = (dx * incoming.x + dz * incoming.z) / ((Math.hypot(dx, dz) || 1) * incomingLength);
          if (dot > 0.6 && (!next || dot > next.dot)) next = { dot, way: candidate, index: at + step, direction: step };
        }
      }
      if (!next) break;
      visited.add(next.way);
      current = next.way;
      index = next.index;
      direction = next.direction;
    }
    return path;
  }

  /**
   * Where each bridge meets the road (or track) leading onto it. The terrain model has the
   * bridge removed, and with it the end of the embankment: the OSM node where the bridge
   * begins often lies on the slope down into that gap, so taking the ground there would start
   * the deck too low, with a sharp dip where the road meets it. Instead the approach road's
   * grade (APPROACH_FIT metres out from the end) is extended to the end: the deck starts at
   * that height, and the approach is filled up to it (an embankment fill, like an underpass).
   * Returns Map(node key → { height, fill }).
   */
  bridgeApproaches() {
    const approaches = new Map();
    if (this.terrain.flat) return approaches;
    const railways = this.mapRailways ?? [];
    const all = [...(this.mapWays ?? []), ...railways];
    if (!all.some((way) => way.bridge)) return approaches;
    const keyOf = (point) => `${point.lon.toFixed(7)},${point.lat.toFixed(7)}`;
    const groundAt = new Map();
    for (const way of all) {
      if (way.bridge || way.tunnel || way.points.length < 2) continue;
      way.points.forEach((point, index) => {
        const key = keyOf(point);
        if (!groundAt.has(key)) groundAt.set(key, []);
        groundAt.get(key).push({ way, index });
      });
    }
    for (const way of all) {
      if (!way.bridge || way.points.length < 2) continue;
      const points = this.localFeature(way).points;
      for (const end of [0, 1]) {
        const key = keyOf(end ? way.points.at(-1) : way.points[0]);
        if (approaches.has(key) || !groundAt.has(key)) continue;
        const p = end ? points.at(-1) : points[0];
        const q = end ? points.at(-2) : points[1];
        const inward = { x: q.x - p.x, z: q.z - p.z };
        const inwardLength = Math.hypot(inward.x, inward.z) || 1;
        // The ground way leaving the end most nearly straight on.
        let best = null;
        for (const { way: ground, index } of groundAt.get(key)) {
          const local = this.localFeature(ground).points;
          for (const step of [-1, 1]) {
            if (!local[index + step]) continue;
            const path = [];
            for (let k = index; k >= 0 && k < local.length; k += step) path.push(local[k]);
            const dx = path[1].x - path[0].x;
            const dz = path[1].z - path[0].z;
            const dot = (dx * inward.x + dz * inward.z) / ((Math.hypot(dx, dz) || 1) * inwardLength);
            if (dot < -0.3 && (!best || dot < best.dot)) best = { dot, path, ground };
          }
        }
        if (!best) continue;
        // Points along the approach, straight on beyond its last node.
        const { path } = best;
        const along = (distance) => {
          let walked = 0;
          for (let k = 1; k < path.length; k++) {
            const length = Math.hypot(path[k].x - path[k - 1].x, path[k].z - path[k - 1].z);
            if (walked + length >= distance || k === path.length - 1) {
              const t = length ? (distance - walked) / length : 0;
              return { x: path[k - 1].x + (path[k].x - path[k - 1].x) * t, z: path[k - 1].z + (path[k].z - path[k - 1].z) * t };
            }
            walked += length;
          }
          return path[0];
        };
        const heightAlong = (distance) => {
          const point = along(distance);
          return this.terrain.heightAt(point.x, point.z);
        };
        // Least-squares grade of the approach beyond the end's disturbance, limited to 8 %.
        const fit = [];
        for (let distance = APPROACH_FIT[0]; distance <= APPROACH_FIT[1]; distance += 2) fit.push([distance, heightAlong(distance)]);
        const meanS = fit.reduce((sum, [d]) => sum + d, 0) / fit.length;
        const meanH = fit.reduce((sum, [, h]) => sum + h, 0) / fit.length;
        const grade = Math.max(-0.08, Math.min(0.08,
          fit.reduce((sum, [d, h]) => sum + (d - meanS) * (h - meanH), 0) / (fit.reduce((sum, [d]) => sum + (d - meanS) ** 2, 0) || 1)));
        const line = (distance) => meanH + grade * (distance - meanS);
        // The fill runs out from the end to where the ground meets the line again.
        let reach = APPROACH_FIT[1];
        for (let distance = 2; distance <= APPROACH_FIT[1]; distance += 1) {
          if (Math.abs(heightAlong(distance) - line(distance)) < 0.15) {
            reach = distance + 2;
            break;
          }
        }
        const fillPoints = [];
        const heights = [];
        for (let distance = 0; distance <= reach; distance += 2) {
          fillPoints.push(along(distance));
          heights.push(line(distance));
        }
        approaches.set(key, {
          height: line(0),
          fill: { points: fillPoints, heights, halfWidth: bridgeHalfWidth(best.ground, railways.includes(best.ground)) + 1, way: best.ground, openStart: true },
        });
      }
    }
    return approaches;
  }

  /**
   * Deck profiles of all bridges. A bridge way ends on the ground where it meets a road that
   * is not a bridge (or where it ends); where it continues as another bridge way of the chain
   * (OSM splits long viaducts), the joint height is interpolated along the chain. Between its
   * ends the deck runs straight, raised by a crest wherever a road, path, railway or river
   * beneath needs clearance (lower layers first, so a bridge over a bridge clears its deck).
   */
  bridgeDecks(approaches = new Map()) {
    if (this.terrain.flat) return [];
    const railways = this.mapRailways ?? [];
    const all = [...(this.mapWays ?? []), ...railways];
    const keyOf = (point) => `${point.lon.toFixed(7)},${point.lat.toFixed(7)}`;
    const groundNodes = new Set();
    for (const way of all) {
      if (!way.bridge) for (const point of way.points) groundNodes.add(keyOf(point));
    }
    const bridges = all.filter((way) => way.bridge && way.points.length >= 2).map((way) => {
      const points = this.localFeature(way).points;
      const lengths = [0];
      for (let index = 1; index < points.length; index++) {
        lengths.push(lengths[index - 1] + Math.hypot(points[index].x - points[index - 1].x, points[index].z - points[index - 1].z));
      }
      const nodeKeys = new Set(way.points.map(keyOf));
      return { way, rail: railways.includes(way), layer: wayLevel(way), points, lengths, nodeKeys, ends: [keyOf(way.points[0]), keyOf(way.points.at(-1))] };
    });
    const nodes = new Map();
    for (const bridge of bridges) {
      bridge.ends.forEach((key, end) => {
        if (!nodes.has(key)) {
          const point = end ? bridge.points.at(-1) : bridge.points[0];
          nodes.set(key, { links: [], height: approaches.get(key)?.height ?? this.heightAt(point.x, point.z) });
        }
      });
      const length = Math.max(1, bridge.lengths.at(-1));
      nodes.get(bridge.ends[0]).links.push({ key: bridge.ends[1], weight: 1 / length });
      nodes.get(bridge.ends[1]).links.push({ key: bridge.ends[0], weight: 1 / length });
    }
    const free = [...nodes].filter(([key, node]) => !groundNodes.has(key) && node.links.length >= 2).map(([, node]) => node);
    for (let pass = 0; pass < 200 && free.length; pass++) {
      for (const node of free) {
        let sum = 0;
        let weights = 0;
        for (const { key, weight } of node.links) {
          sum += nodes.get(key).height * weight;
          weights += weight;
        }
        node.height = sum / weights;
      }
    }
    const others = [
      ...(this.mapWays ?? []).map((way) => ({ way, kind: "road" })),
      ...railways.map((way) => ({ way, kind: "rail" })),
      ...(this.mapWaterways ?? []).map((way) => ({ way, kind: "water" })),
    ].filter(({ way }) => way.points.length >= 2 && !way.tunnel);
    const decks = [];
    const heightsByWay = new Map();
    const deckHeightOf = (way, x, z) => {
      const deck = heightsByWay.get(way);
      if (!deck) return this.heightAt(x, z);
      let best = null;
      for (let index = 1; index < deck.points.length; index++) {
        const a = deck.points[index - 1];
        const b = deck.points[index];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const lengthSquared = dx * dx + dz * dz || 1;
        const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / lengthSquared));
        const distance = Math.hypot(x - a.x - dx * t, z - a.z - dz * t);
        if (!best || distance < best.distance) best = { distance, height: deck.heights[index - 1] + (deck.heights[index] - deck.heights[index - 1]) * t };
      }
      return best.height;
    };
    bridges.sort((a, b) => a.layer - b.layer);
    for (const bridge of bridges) {
      const { way, points, lengths, layer } = bridge;
      const slab = bridgeSlab(way, bridge.rail);
      const box = this.localFeature(way);
      const minimums = [];
      for (const { way: other, kind } of others) {
        if (other === way || (other.bridge && wayLevel(other) >= layer)) continue;
        const otherBox = this.localFeature(other);
        if (otherBox.maxX < box.minX || otherBox.minX > box.maxX || otherBox.maxZ < box.minZ || otherBox.minZ > box.maxZ) continue;
        // Roads joining the bridge at its nodes pass over it, not under.
        if (other.points.some((point) => bridge.nodeKeys.has(keyOf(point)))) continue;
        for (let i = 1; i < points.length; i++) {
          for (let j = 1; j < otherBox.points.length; j++) {
            const t = segmentCrossing(points[i - 1], points[i], otherBox.points[j - 1], otherBox.points[j]);
            if (t === null) continue;
            const x = points[i - 1].x + (points[i].x - points[i - 1].x) * t;
            const z = points[i - 1].z + (points[i].z - points[i - 1].z) * t;
            const under = other.bridge ? deckHeightOf(other, x, z) : this.heightAt(x, z);
            // Level over the whole width of what passes beneath, with a little margin.
            const halfSpan = (kind === "water" ? 2 : bridgeHalfWidth(other, kind === "rail")) + 2;
            minimums.push({
              at: lengths[i - 1] + (lengths[i] - lengths[i - 1]) * t,
              height: under + clearanceUnder(other, kind) + slab,
              // Below this the way beneath is lowered (clearanceCuttings).
              hard: under + clearanceUnder(other, kind, true) + slab,
              halfSpan, other, kind, x, z,
            });
          }
        }
      }
      // The deck never dips into the ground between its ends.
      const total = lengths.at(-1);
      for (let index = 1; index < points.length; index++) {
        const steps = Math.ceil((lengths[index] - lengths[index - 1]) / 2);
        for (let k = 0; k < steps; k++) {
          const at = lengths[index - 1] + (lengths[index] - lengths[index - 1]) * (k / steps);
          if (at < total * 0.15 || at > total * 0.85) continue;
          const t = k / steps;
          const x = points[index - 1].x + (points[index].x - points[index - 1].x) * t;
          const z = points[index - 1].z + (points[index].z - points[index - 1].z) * t;
          minimums.push({ at, height: this.heightAt(x, z) + 0.3 });
        }
      }
      // The profile is carried by points every 4 m, so a crest between two nodes survives.
      const dense = resamplePolyline(points, 4);
      const denseLengths = [0];
      for (let index = 1; index < dense.length; index++) {
        denseLengths.push(denseLengths[index - 1] + Math.hypot(dense[index].x - dense[index - 1].x, dense[index].z - dense[index - 1].z));
      }
      const heights = deckProfile(denseLengths, nodes.get(bridge.ends[0]).height, nodes.get(bridge.ends[1]).height, minimums, 12, deckMaxGrade(way, bridge.rail));
      heightsByWay.set(way, { points: dense, heights });
      // Crossings the deck could not clear: what passes beneath is lowered (clearanceCuttings).
      const deficits = [];
      for (const minimum of minimums) {
        // Only roads and railways are taken down; a path keeps to the ground beside them.
        if (!minimum.other || minimum.other.bridge || minimum.kind === "water" || (minimum.kind === "road" && NON_DRIVEABLE_WAY_TYPES.has(minimum.other.type))) continue;
        let k = 1;
        while (k < denseLengths.length - 1 && denseLengths[k] < minimum.at) k++;
        const span = denseLengths[k] - denseLengths[k - 1] || 1;
        const deckThere = heights[k - 1] + (heights[k] - heights[k - 1]) * Math.max(0, Math.min(1, (minimum.at - denseLengths[k - 1]) / span));
        const deficit = minimum.hard - deckThere;
        if (deficit > 0.15) deficits.push({ way: minimum.other, kind: minimum.kind, x: minimum.x, z: minimum.z, depth: deficit + 0.1, deckHalfWidth: bridgeHalfWidth(way, bridge.rail) + BRIDGE.cornice });
      }
      // Ground under the deck stays below the slab, rising to the deck at an end on the ground.
      const depth = slab + 0.3;
      const denseTotal = denseLengths.at(-1);
      const startOnGround = groundNodes.has(bridge.ends[0]);
      const endOnGround = groundNodes.has(bridge.ends[1]);
      const cuts = denseLengths.map((at) => depth * Math.min(1, startOnGround ? at / 6 : 1, endOnGround ? (denseTotal - at) / 6 : 1));
      decks.push({ way, points: dense, heights, cuts, layer, halfWidth: bridgeHalfWidth(way, bridge.rail) + BRIDGE.cornice, deficits });
    }
    return decks;
  }

  /**
   * Carriageways are drawn per level: the ground (tunnels are underground and not drawn) and
   * each bridge layer, so a road and the bridge over it are separate surfaces.
   */
  buildLevelNetworks() {
    if (!this.roadNetwork) return;
    const ways = this.mapWays ?? [];
    if (this.terrain.flat || !ways.some((way) => way.bridge || way.tunnel)) {
      this.levelNetworks = new Map([[0, this.roadNetwork]]);
      return;
    }
    const levels = new Map([[0, []]]);
    for (const way of ways) {
      if (way.tunnel) continue;
      const level = wayLevel(way);
      if (!levels.has(level)) levels.set(level, []);
      levels.get(level).push(way);
    }
    this.levelNetworks = new Map([...levels].map(([level, list]) => [level, buildRoadNetwork(
      list,
      (lon, lat) => this.geoToLocal(lon, lat),
      (type) => !NON_DRIVEABLE_WAY_TYPES.has(type),
      { rank: (way) => this.roadStyle(way.type).rank }
    )]));
  }

  /** Fetches terrain.json / terrain.bin beside the world data (flat when they are absent). */
  async loadTerrain(baseUrl) {
    this.setTerrain(await loadTerrain(new URL(baseUrl, globalThis.location?.href)));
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
    this.buildReliefMask();
    this.wayGridsLocked = true;
    this.localFeatureCache = new WeakMap();
  }

  /** Main thread: global data, shared textures and the ground. Tiles are streamed separately. */
  async load(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Nie udało się pobrać danych świata: ${response.status}`);
    this.initBase(await response.json());
    await this.loadTerrain(url);
    // The PBR library is created lazily so unit tests (no DOM) never touch it.
    const { createTextureLibrary } = await import("./textures.js");
    // Impostor atlases are added to this same object later (tiles reference it by name).
    this.textures = Object.assign(this.textures ?? {}, createTextureLibrary(), {
      signs: this.createSignTexture(),
    });
    this.bindTextureAliases();

    // UVs in metres, like the area meshes, so the lawn has the same scale everywhere. With a
    // terrain model this is a coarse far-away terrain; loaded tiles lay their own finer ground.
    const groundMaterial = new THREE.MeshStandardMaterial({
      color: LAWN_TINTS.ground,
      ...this.textureSet("lawn"),
      roughness: 1,
    });
    groundMaterial.userData.shader = "ground";
    applyMaterialShader(groundMaterial);
    Object.assign(groundMaterial, {
      stencilWrite: true,
      stencilRef: TILE_GROUND_STENCIL,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: THREE.KeepStencilOp,
    });
    // Tested against the depth of the terrain like the tiles' ground layers; writes none.
    groundMaterial.depthWrite = false;
    if (this.terrain.flat) {
      const geometry = new THREE.PlaneGeometry(this.areaSize, this.areaSize).rotateX(-Math.PI / 2);
      const uv = geometry.attributes.uv;
      for (let index = 0; index < uv.count; index++) {
        uv.setXY(index, geometry.attributes.position.getX(index), geometry.attributes.position.getZ(index));
      }
      this.scene.add(this.baseGroundMesh(geometry, groundMaterial));
    } else {
      this.addBaseGroundChunks(groundMaterial);
    }
    // With relief the tiles bring heightfields; the plane only catches a car off the map.
    this.physics?.addGround?.(this.areaSize, this.terrain.flat ? 0 : this.lowestHeight() - 30);
  }

  /** A piece of the coarse base ground; all pieces share one material. */
  baseGroundMesh(geometry, material) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = true;
    // Drawn after the tiles' own ground and only where none of it was drawn (stencil, see
    // TILE_GROUND_STENCIL): under loaded tiles it would be a hidden full-screen layer.
    mesh.renderOrder = GROUND_ORDER.ground + 0.5;
    mesh.name = "baseGround";
    return mesh;
  }

  /**
   * The coarse terrain of the whole map (64 m grid) in square chunks of
   * BASE_GROUND_CHUNK_CELLS × BASE_GROUND_CHUNK_CELLS cells, so the camera culls the chunks
   * outside the view instead of transforming the whole map every frame. A chunk whose every
   * tile has laid its own ground is hidden (setTileGroundLoaded): the stencil would reject all
   * of it anyway. Vertices are those of one map-wide grid; normals come from the heights of
   * the neighbouring vertices, also across chunk edges, so no seams show between chunks.
   */
  addBaseGroundChunks(material) {
    const size = this.areaSize;
    const min = -size / 2;
    const cells = Math.round(size / 64);
    const step = size / cells;
    const coordinate = (index) => min + (size * index) / cells;
    // Heights with a one-vertex ring around the grid, for the normals at the map edge.
    const stride = cells + 3;
    const heights = new Float32Array(stride * stride);
    for (let row = -1; row <= cells + 1; row++) {
      for (let column = -1; column <= cells + 1; column++) {
        heights[(row + 1) * stride + column + 1] = this.heightAt(coordinate(column), coordinate(row));
      }
    }
    const heightAtVertex = (column, row) => heights[(row + 1) * stride + column + 1];
    const tileSize = this.tileSize;
    const group = new THREE.Group();
    group.name = "baseGround";
    this.baseGroundChunksByTile = new Map();
    this.tilesWithGround ??= new Set();
    for (let row0 = 0; row0 < cells; row0 += BASE_GROUND_CHUNK_CELLS) {
      for (let column0 = 0; column0 < cells; column0 += BASE_GROUND_CHUNK_CELLS) {
        const columns = Math.min(BASE_GROUND_CHUNK_CELLS, cells - column0);
        const rows = Math.min(BASE_GROUND_CHUNK_CELLS, cells - row0);
        const width = columns + 1;
        const positions = new Float32Array(width * (rows + 1) * 3);
        const normals = new Float32Array(width * (rows + 1) * 3);
        const uvs = new Float32Array(width * (rows + 1) * 2);
        const normal = new THREE.Vector3();
        for (let row = 0; row <= rows; row++) {
          for (let column = 0; column <= columns; column++) {
            const gridColumn = column0 + column;
            const gridRow = row0 + row;
            const x = coordinate(gridColumn);
            const z = coordinate(gridRow);
            const index = row * width + column;
            positions.set([x, heightAtVertex(gridColumn, gridRow), z], index * 3);
            uvs.set([x, z], index * 2);
            normal.set(
              (heightAtVertex(gridColumn - 1, gridRow) - heightAtVertex(gridColumn + 1, gridRow)) / (2 * step),
              1,
              (heightAtVertex(gridColumn, gridRow - 1) - heightAtVertex(gridColumn, gridRow + 1)) / (2 * step)
            ).normalize();
            normals.set([normal.x, normal.y, normal.z], index * 3);
          }
        }
        const indices = [];
        for (let row = 0; row < rows; row++) {
          for (let column = 0; column < columns; column++) {
            const a = row * width + column;
            const b = a + 1;
            const c = a + width;
            const d = c + 1;
            indices.push(a, c, b, b, c, d);
          }
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
        geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
        geometry.setIndex(indices);
        geometry.computeBoundingSphere();
        const mesh = this.baseGroundMesh(geometry, material);
        group.add(mesh);
        // Every tile the chunk overlaps, even partly: all of them must bring their ground.
        const chunk = { mesh, tiles: [] };
        const minX = coordinate(column0);
        const maxX = coordinate(column0 + columns);
        const minZ = coordinate(row0);
        const maxZ = coordinate(row0 + rows);
        for (let tileZ = Math.floor(minZ / tileSize); tileZ < Math.ceil(maxZ / tileSize); tileZ++) {
          for (let tileX = Math.floor(minX / tileSize); tileX < Math.ceil(maxX / tileSize); tileX++) {
            const key = `${tileX}_${tileZ}`;
            chunk.tiles.push(key);
            if (!this.baseGroundChunksByTile.has(key)) this.baseGroundChunksByTile.set(key, []);
            this.baseGroundChunksByTile.get(key).push(chunk);
          }
        }
        mesh.visible = !chunk.tiles.every((key) => this.tilesWithGround.has(key));
      }
    }
    this.scene.add(group);
  }

  /** Tile streamer: a tile's own ground (`tileGround`) was added or removed. */
  /**
   * Garden zones of a loaded tile (from the tile worker; null when it unloads). Areas whose
   * grass changes are queued in `grassChanges` for the grass field to regrow.
   */
  setTilePlots(key, zones) {
    this.plotZones ??= createPlotZoneIndex();
    const changed = this.plotZones.set(key, zones);
    if (changed) (this.grassChanges ??= []).push(changed);
  }

  setTileGroundLoaded(key, loaded) {
    this.tilesWithGround ??= new Set();
    if (loaded) this.tilesWithGround.add(key);
    else this.tilesWithGround.delete(key);
    for (const chunk of this.baseGroundChunksByTile?.get(key) ?? []) {
      chunk.mesh.visible = !chunk.tiles.every((tile) => this.tilesWithGround.has(tile));
    }
  }

  lowestHeight() {
    const meta = this.terrain.meta;
    if (!meta) return 0;
    let low = Infinity;
    for (let z = 0; z < meta.height; z += 8) {
      for (let x = 0; x < meta.width; x += 8) low = Math.min(low, this.heightAt(meta.x0 + x * meta.cellSize, meta.z0 + z * meta.cellSize));
    }
    return low;
  }

  /** Square grid of the terrain, `cells` × `cells`, from (minX, minZ), facing up. */
  createTerrainGeometry(minX, minZ, size, cells) {
    const positions = new Float32Array((cells + 1) * (cells + 1) * 3);
    const uvs = new Float32Array((cells + 1) * (cells + 1) * 2);
    for (let row = 0; row <= cells; row++) {
      for (let column = 0; column <= cells; column++) {
        const x = minX + (size * column) / cells;
        const z = minZ + (size * row) / cells;
        const index = row * (cells + 1) + column;
        positions.set([x, this.groundHeight(x, z), z], index * 3);
        uvs.set([x, z], index * 2);
      }
    }
    const indices = [];
    for (let row = 0; row < cells; row++) {
      for (let column = 0; column < cells; column++) {
        const a = row * (cells + 1) + column;
        const b = a + 1;
        const c = a + cells + 1;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    return geometry;
  }

  /**
   * The tile's own ground: an 8 m terrain grid under all land use, and the same heights as a
   * physics heightfield the car drives on.
   */
  addTileGround(rect) {
    if (this.terrain.flat) return;
    const size = rect.maxX - rect.minX;
    // 2 m where the 1 m model has embankments and cuttings, 8 m elsewhere (finer where the
    // micro-relief needs it).
    const cell = Math.min(this.terrain.hasDetail?.(rect) ? 2 : 8, RELIEF.enabled && RELIEF.amplitude > 0 ? RELIEF.step : Infinity);
    const cells = Math.round(size / cell);
    const geometry = this.createTerrainGeometry(rect.minX, rect.minZ, size, cells);
    const material = new THREE.MeshStandardMaterial({ color: LAWN_TINTS.ground, ...this.textureSet("lawn"), roughness: 1 });
    material.userData.shader = "ground";
    // The ground writes the depth the ground layers test against, as if it lay
    // WORLD.terrainDepthDrop lower (ground() in materialShaders.js): layers painted on it pass, a
    // hill still hides what lies behind it, and no depth-only copy of the grid is drawn.
    material.userData.shaderParams = { depthDrop: WORLD.terrainDepthDrop };
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = true;
    makeGroundLayer(mesh, GROUND_ORDER.ground);
    material.depthWrite = true;
    mesh.userData.drape = "none";
    // markTileGround (main thread) makes it write the stencil the base ground tests.
    mesh.name = "tileGround";
    this.scene.add(mesh);
    // Rapier heightfield: (nrows + 1) × (ncols + 1) heights, column-major, rows along z,
    // centred on the collider; the same grid as the mesh above.
    const heights = new Float32Array((cells + 1) * (cells + 1));
    for (let column = 0; column <= cells; column++) {
      for (let row = 0; row <= cells; row++) {
        heights[column * (cells + 1) + row] = this.groundHeight(rect.minX + (size * column) / cells, rect.minZ + (size * row) / cells);
      }
    }
    this.physics?.addHeightfield?.({
      nrows: cells,
      ncols: cells,
      heights,
      scale: { x: size, y: 1, z: size },
      translation: { x: rect.minX + size / 2, y: 0, z: rect.minZ + size / 2 },
    });
  }

  /**
   * Lays everything built for the tile onto the terrain. Geometry in world coordinates is
   * moved vertex by vertex (ground layers and low, long things such as kerbs, rails and fences
   * are first split so they follow the ground between their ends; ground layers also take the
   * terrain's slope as their normal), instances by their position, other objects as a whole.
   * Modes (`userData.drape`): "terrain" follows the bare ground (land use, water, vegetation,
   * plots, ground-level roads: the default for ground layers up to water), "deck:<layer>" the
   * decks of that bridge layer (bridge carriageways and paths), "surface" a deck only where it
   * stands on a bridge (surfaceHeight: the default for the rest) and "none" stays (built at
   * its own heights: tile ground, buildings, bridges).
   */
  drapeTile() {
    if (this.terrain.flat) return;
    const terrain = this.terrain;
    const tileKey = `${this.tileRect?.minX}:${this.tileRect?.minZ}`;
    const surfaceHeight = (x, z) => this.surfaceHeight(x, z);
    const groundHeight = (x, z) => this.groundHeight(x, z);
    const relief = RELIEF.enabled && RELIEF.amplitude > 0;
    const deckHeights = new Map();
    const deckHeight = (mode) => {
      if (!deckHeights.has(mode)) {
        const level = Number(mode.slice(5));
        deckHeights.set(mode, (x, z) => terrain.bridgeHeightAt(x, z, level) ?? terrain.heightAt(x, z));
      }
      return deckHeights.get(mode);
    };
    // Finer steps where the 1 m model has embankments and cuttings.
    const detail = this.tileRect && terrain.hasDetail?.(this.tileRect);
    const done = new Set();
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    for (const object of [...this.scene.children]) {
      const mode = object.userData.drape ??
        (object.userData.groundLayer && object.renderOrder <= GROUND_ORDER.water ? "terrain" : "surface");
      if (mode === "none") continue;
      // Paved ground layers (roads, paths: the "wet" shader) and water stay on the smooth
      // model; everything else on the terrain follows the micro-relief (zero near ways anyway).
      const shader = object.material?.userData?.shader;
      const smooth = object.userData.groundLayer && (shader === "wet" || shader === "water");
      const natural = mode === "terrain" && relief && !smooth;
      const heightOf = mode === "terrain" ? (natural ? groundHeight : terrain.heightAt) : mode.startsWith("deck:") ? deckHeight(mode) : surfaceHeight;
      object.updateMatrixWorld(true);
      const identity = object.matrixWorld.equals(IDENTITY_MATRIX);
      if (object.isInstancedMesh && identity) {
        const count = Math.min(object.instanceMatrix.count, Math.max(object.count, object.userData.treeBatch?.capacity ?? 0));
        for (let index = 0; index < count; index++) {
          object.getMatrixAt(index, matrix);
          position.setFromMatrixPosition(matrix);
          matrix.elements[13] += heightOf(position.x, position.z);
          object.setMatrixAt(index, matrix);
        }
        object.instanceMatrix.needsUpdate = true;
        object.computeBoundingSphere();
        continue;
      }
      if ((object.isMesh || object.isLine || object.isLineSegments) && identity && !object.geometry.userData.sharedRef) {
        let geometry = object.geometry;
        if (done.has(geometry)) continue;
        if (geometry.userData.drapedIn) geometry = geometry.clone();
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        const low = geometry.boundingBox.max.y - geometry.boundingBox.min.y < 3;
        if (object.isMesh && (object.userData.groundLayer || low)) {
          if (object.userData.drapeStep) {
            geometry = tessellateGeometry(geometry, object.userData.drapeStep);
          } else {
            // Split only where the terrain bends: ground layers are painted over the ground
            // (their depth test is against a surface WORLD.terrainDepthDrop lower), so a few cm
            // are invisible; low solid things (kerbs, rails, fences) follow it more closely.
            const ground = object.userData.groundLayer;
            const maxStep = ground ? (natural ? Math.min(DRAPE_MAX_STEP.ground, RELIEF.step) : DRAPE_MAX_STEP.ground) : DRAPE_MAX_STEP.solid;
            geometry = tessellateGeometry(geometry, maxStep, {
              heightOf,
              minLength: detail ? 2 : ground ? 6 : 4,
              tolerance: ground ? DRAPE_TOLERANCE.ground : DRAPE_TOLERANCE.solid,
            });
          }
        }
        const positions = geometry.attributes.position;
        for (let index = 0; index < positions.count; index++) {
          positions.setY(index, positions.getY(index) + heightOf(positions.getX(index), positions.getZ(index)));
        }
        const normals = geometry.attributes.normal;
        if (object.userData.groundLayer && normals) {
          for (let index = 0; index < positions.count; index++) {
            const x = positions.getX(index);
            const z = positions.getZ(index);
            const n = new THREE.Vector3(heightOf(x - 1, z) - heightOf(x + 1, z), 2, heightOf(x, z - 1) - heightOf(x, z + 1)).normalize();
            if (normals.getY(index) < 0) n.negate();
            normals.setXYZ(index, n.x, n.y, n.z);
          }
        }
        geometry.userData.drapedIn = tileKey;
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        object.geometry = geometry;
        done.add(geometry);
        continue;
      }
      object.position.y += heightOf(object.position.x, object.position.z);
    }
  }

  /** Inside the worker textures are only names; the main thread swaps in the real ones. */
  useTextureTokens() {
    const names = [...TEXTURE_NAMES, "signs", "impostor-oak", "impostor-pine"];
    this.textures = Object.fromEntries(names.map((name) => [name, { isTextureToken: true, name }]));
    this.bindTextureAliases();
  }

  bindTextureAliases() {
    this.roadTexture = this.textures.road;
    this.facadeTexture = this.textures.facade;
    this.roofTexture = this.textures.roof;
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
        // The whole polygon (local), for things that follow its real edge: field margins,
        // pond banks, crop direction.
        outline: ring,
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
      this.addTileGround(rect);
      this.addAreas(this.areasInRect(rect));
      // Ground level (tunnels are underground and not drawn), then each bridge layer above.
      const groundWays = ways.filter((way) => !way.bridge && !way.tunnel);
      this.withDrape("terrain", () => this.addPaths(groundWays));
      const roadSurface = (this.levelNetworks?.get(0) ?? this.roadNetwork).extract(rect, ROAD_GRID_STEP);
      this.withDrape("terrain", () => this.addRoadSurface(roadSurface));
      this.asDetail(() => this.withDrape("terrain", () => this.addRoadKerbs(roadSurface)), "near");
      this.asDetail(() => this.withDrape("terrain", () => this.addRoadKerbs(roadSurface, { simple: true })), "far");
      //this.asDetail(() => this.addRoadsideDitches(roadSurface));
      this.asDetail(() => this.addGuidePosts(rect));
      this.asDetail(() => this.withDrape("terrain", () => this.addRoadMarkings(groundWays, pois)), "near");
      for (const [level, network] of this.levelNetworks ?? []) {
        if (level === 0) continue;
        const levelWays = ways.filter((way) => way.bridge && !way.tunnel && wayLevel(way) === level);
        const mode = `deck:${level}`;
        this.withDrape(mode, () => this.addPaths(levelWays));
        this.withDrape(mode, () => this.addRoadSurface(network.extract(rect, ROAD_GRID_STEP)));
        this.asDetail(() => this.withDrape(mode, () => this.addRoadMarkings(levelWays, [])), "near");
      }
      this.addLineFeatures(
        this.linesInRect(this.mapWaterways, rect),
        this.linesInRect(this.mapRailways, rect),
        this.linesInRect(this.mapBarriers, rect),
        this.powerLinesInRect(rect),
        ways
      );
      this.withDrape("none", () => this.addBridges(ways, this.linesInRect(this.mapRailways, rect)));
      this.asDetail(() => this.withDrape("terrain", () => this.addGuardRails(rect)));
      this.tilePlotHouses = [];
      this.tilePlotZones = [];
      this.pendingGardenTrees = [];
      this.pendingProps = [];
      // Plots, buildings and vegetation stand on the ground even beside a bridge.
      this.asDetail(() => this.withDrape("terrain", () => this.addPlotFences(rect)), "near");
      this.asDetail(() => this.withDrape("terrain", () => this.addGardens()));
      this.pendingShopSigns = [];
      // Buildings are built at their own (levelled) height.
      this.withDrape("none", () => this.addBuildings(tile.buildings ?? []));
      this.asDetail(() => this.withDrape("none", () => this.addShopSigns(this.pendingShopSigns)));
      this.asDetail(() => this.withDrape("terrain", () => this.addGrass(this.mapAreas)));
      this.asDetail(() => this.withDrape("terrain", () => this.addWildPlants()));
      this.asDetail(() => this.withDrape("terrain", () => this.addProps(ways)));
      await this.withDrape("terrain", () => this.addTrees(tile.trees ?? [], this.mapAreas));
      await this.asDetail(() => this.addPointsOfInterest(pois));
      this.drapeTile();
    } finally {
      this.tileRect = null;
      this.pendingShopSigns = null;
      this.tilePlotHouses = null;
      this.pendingGardenTrees = null;
      this.pendingProps = null;
    }
  }

  /** Sets how drapeTile lays the objects that `build` adds onto the terrain (unless already set). */
  withDrape(mode, build) {
    const before = this.scene.children.length;
    const mark = () => {
      for (const child of this.scene.children.slice(before)) child.userData.drape ??= mode;
    };
    const result = build();
    if (result?.then) return result.then((value) => {
      mark();
      return value;
    });
    mark();
    return result;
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

  /**
   * How far the edges of `area` (a map area or a tile piece of one) are warped: per kind,
   * faded out for small polygons. Sized from the whole polygon, so all pieces agree.
   */
  areaWarpAmplitude(area) {
    const amplitude = WORLD.areaEdgeWarp?.[area.kind] ?? 0;
    if (!amplitude) return 0;
    const ring = area.outline ?? this.localFeature(area).points;
    this.areaWarpCache ??= new WeakMap();
    let size = this.areaWarpCache.get(ring);
    if (size === undefined) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const point of ring) {
        minX = Math.min(minX, point.x);
        maxX = Math.max(maxX, point.x);
        minZ = Math.min(minZ, point.z);
        maxZ = Math.max(maxZ, point.z);
      }
      size = Math.min(maxX - minX, maxZ - minZ);
      this.areaWarpCache.set(ring, size);
    }
    return amplitude * smoothstep(6, 30, size);
  }

  /** Whether (x, z) lies inside `area` as drawn (with its warped edge); `feature` is its localFeature. */
  insideWarpedArea(area, feature, x, z) {
    const amplitude = this.areaWarpAmplitude(area);
    if (amplitude) {
      // The warp is smooth and small, so p − offset(p) is a close inverse.
      const offset = edgeWarpOffset(x, z);
      x -= offset.x * amplitude;
      z -= offset.z * amplitude;
    }
    if (x < feature.minX || x > feature.maxX || z < feature.minZ || z > feature.maxZ) return false;
    return pointInPolygon(x, z, feature.points);
  }

  /**
   * Whether (x, z) is in water or within `margin` m of it: water areas as drawn (warped edges,
   * islands excluded) and waterway ribbons. Built from global data, so tiles agree.
   */
  isWaterAt(x, z, margin = 0) {
    const cellSize = 64;
    if (!this.waterIndex || this.waterIndex.areas !== this.mapAreas || this.waterIndex.lines !== this.mapWaterways) {
      const grid = new Map();
      const add = (minX, maxX, minZ, maxZ, entry) => {
        for (let cx = Math.floor((minX - 4) / cellSize); cx <= Math.floor((maxX + 4) / cellSize); cx++) {
          for (let cz = Math.floor((minZ - 4) / cellSize); cz <= Math.floor((maxZ + 4) / cellSize); cz++) {
            const key = `${cx}:${cz}`;
            if (!grid.has(key)) grid.set(key, []);
            grid.get(key).push(entry);
          }
        }
      };
      for (const area of this.mapAreas ?? []) {
        if (!WATER_AREA_KINDS.has(area.kind) || area.points.length < 4) continue;
        const feature = this.localFeature(area);
        const holes = (area.holes ?? []).map((hole) => hole.map((point) => this.geoToLocal(point.lon, point.lat)));
        add(feature.minX, feature.maxX, feature.minZ, feature.maxZ, { area, feature, holes });
      }
      for (const waterway of this.mapWaterways ?? []) {
        const points = this.localFeature(waterway).points;
        const halfWidth = (waterway.width ?? 3) / 2;
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1];
          const b = points[i];
          add(Math.min(a.x, b.x) - halfWidth, Math.max(a.x, b.x) + halfWidth,
            Math.min(a.z, b.z) - halfWidth, Math.max(a.z, b.z) + halfWidth, { a, b, halfWidth });
        }
      }
      this.waterIndex = { areas: this.mapAreas, lines: this.mapWaterways, grid };
    }
    for (const entry of this.waterIndex.grid.get(`${Math.floor(x / cellSize)}:${Math.floor(z / cellSize)}`) ?? []) {
      if (entry.a) {
        const limit = entry.halfWidth + margin;
        if (distanceToSegmentSquared(x, z, entry.a, entry.b) < limit * limit) return true;
        continue;
      }
      const amplitude = this.areaWarpAmplitude(entry.area);
      const offset = amplitude ? edgeWarpOffset(x, z) : { x: 0, z: 0 };
      const qx = x - offset.x * amplitude;
      const qz = z - offset.z * amplitude;
      const { feature } = entry;
      if (qx < feature.minX - margin || qx > feature.maxX + margin || qz < feature.minZ - margin || qz > feature.maxZ + margin) continue;
      if (pointInPolygon(qx, qz, feature.points)) {
        if (!entry.holes.some((hole) => pointInPolygon(qx, qz, hole) && distanceToRing(qx, qz, hole) >= margin)) return true;
      } else if (margin > 0 && distanceToRing(qx, qz, feature.points) < margin) {
        return true;
      }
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

  /** Whether (x, z) lies inside or within `margin` m of a building of the tile being built. */
  pointNearBuilding(x, z, margin) {
    const cellSize = 32;
    if (this.buildingProximity?.source !== this.mapBuildings) {
      const grid = new Map();
      for (const building of this.mapBuildings ?? []) {
        if (building.points.length < 3) continue;
        const points = building.points.map((point) => this.geoToLocal(point.lon, point.lat));
        const entry = { points };
        const xs = points.map((point) => point.x);
        const zs = points.map((point) => point.z);
        for (let cx = Math.floor((Math.min(...xs) - 4) / cellSize); cx <= Math.floor((Math.max(...xs) + 4) / cellSize); cx++) {
          for (let cz = Math.floor((Math.min(...zs) - 4) / cellSize); cz <= Math.floor((Math.max(...zs) + 4) / cellSize); cz++) {
            const key = `${cx}:${cz}`;
            if (!grid.has(key)) grid.set(key, []);
            grid.get(key).push(entry);
          }
        }
      }
      this.buildingProximity = { source: this.mapBuildings, grid };
    }
    for (const { points } of this.buildingProximity.grid.get(`${Math.floor(x / cellSize)}:${Math.floor(z / cellSize)}`) ?? []) {
      if (pointInPolygon(x, z, points) || distanceToRing(x, z, points) < margin) return true;
    }
    return false;
  }

  /** Tint of the lawn texture on land use `kind` (null: the bare terrain), as a hex colour. */
  lawnTint(kind) {
    return kind ? LAWN_TINTS[kind] ?? 0xffffff : LAWN_TINTS.ground;
  }

  /** Whether dense grass may grow at (x, z); see `grassAt`. */
  isGrassAt(x, z, candidateAreas = null) {
    return this.grassAt(x, z, candidateAreas) >= 0;
  }

  /**
   * Grass at (x, z): -1 where none grows (roads, paths, non-green land use), otherwise how wild
   * it is, 0 (mown lawn) to 1 (tall meadow with flowers). Wild grass grows in large meadows,
   * on field margins, on open ground outside towns and on rural verges up to the road edge.
   */
  grassAt(x, z, candidateAreas = null, out = null) {
    const cell = `${Math.floor(x / this.driveableRoadGridSize)}:${Math.floor(z / this.driveableRoadGridSize)}`;
    for (const segment of this.walkableWayGrid?.get(cell) ?? []) {
      const limit = segment.width / 2 + 0.5;
      if (distanceToSegmentSquared(x, z, { x: segment.a.x, z: segment.a.y }, { x: segment.b.x, z: segment.b.y }) < limit * limit) {
        return -1;
      }
    }
    let top = null;
    const areas = candidateAreas ?? this.featuresNear(this.mapAreas ?? [], { minX: x, maxX: x, minZ: z, maxZ: z }, 3);
    for (const area of areas) {
      const rank = AREA_RANKS[area.kind] ?? 0;
      if (top && rank <= top.rank) continue;
      const feature = this.localFeature(area);
      // Land use as drawn: natural edges are warped (addAreas).
      if (!this.insideWarpedArea(area, feature, x, z)) continue;
      top = { kind: area.kind, rank, feature };
    }
    if (out) {
      out.kind = top?.kind ?? null;
      out.mown = false;
    }
    // Gardens: nothing on paving, gravel and beds, a mown lawn, a rough strip along the fence.
    const garden = this.plotZones?.at(x, z);
    if (garden === "bare") return -1;
    if (garden) {
      if (garden === "lawn" && out) out.mown = true;
      return garden === "edge" ? 0.5 : 0;
    }
    const rural = !top || RURAL_AREA_KINDS.has(top.kind);
    const road = this.roadDistance(x, z);
    // Kerbed town streets keep a mown strip; country roads have grass up to the asphalt.
    if (road < (rural ? 0.35 : 1.2)) return -1;
    // Beside a roadside ditch (same conditions as addRoadsideDitches, roughly): no tufts in it
    // (they would hover), and the shoulder and the far bank are mown, so the ditch shows.
    let ditchSide = false;
    if (road < DITCH.outer + 1.2 && top && DITCH_AREA_KINDS.has(top.kind)) {
      const way = this.roadNetwork?.sample(x, z)?.way;
      ditchSide = Boolean(way && COUNTRY_ROAD_TYPES.has(way.type) && !this.hasKerb(way, { x, z }));
      if (ditchSide && road > DITCH.inner && road < DITCH.outer) return -1;
    }
    const noise = valueNoise2(x * 0.018, z * 0.018) * 0.65 + valueNoise2(x * 0.07 + 31, z * 0.07) * 0.35;
    let wild;
    if (!top) {
      wild = 0.25 + noise * 0.55;
    } else if (top.kind === "farmland") {
      // Only the field margin (miedza) is grass; the crop itself is drawn by the field shader.
      if (distanceToRing(x, z, top.feature.points) > WORLD.fieldMarginWidth) return -1;
      wild = 0.85;
    } else if (top.kind === "forest") {
      // Glades are grassy; the forest floor itself is not.
      if (!isForestClearing(x, z)) return -1;
      wild = 0.9;
    } else if (!GRASSY_AREA_KINDS.has(top.kind)) {
      return -1;
    } else if (top.kind === "grass") {
      // Small lawns in town are mown; large meadows are wild in patches.
      const size = (top.feature.maxX - top.feature.minX) * (top.feature.maxZ - top.feature.minZ);
      wild = size < 4000 ? 0 : smoothstep(0.3, 0.6, noise);
    } else {
      wild = WILD_GRASS_BY_KIND[top.kind] ?? 0;
    }
    if (ditchSide) return 0.15;
    if (rural && road < 3) wild = Math.max(wild, 0.75);
    return wild;
  }

  /** Signed distance (m) to the nearest carriageway edge; large when there is no road nearby. */
  roadDistance(x, z) {
    if (this.roadNetwork) return this.roadNetwork.distance(x, z);
    let best = Infinity;
    const cell = `${Math.floor(x / this.driveableRoadGridSize)}:${Math.floor(z / this.driveableRoadGridSize)}`;
    for (const segment of this.driveableRoadGrid?.get(cell) ?? []) {
      const distance = Math.sqrt(distanceToSegmentSquared(x, z, { x: segment.a.x, z: segment.a.y }, { x: segment.b.x, z: segment.b.y }));
      best = Math.min(best, distance - segment.width / 2);
    }
    return best;
  }

  /** True when the point lies on a carriageway or within `extraWidth` of its kerb line. */
  pointOverlapsDriveableRoad(point, extraWidth) {
    if (this.roadNetwork) return this.roadNetwork.distance(point.x, point.y) < extraWidth;
    for (const segment of this.driveableRoadGrid?.get(
      `${Math.floor(point.x / this.driveableRoadGridSize)}:${Math.floor(point.y / this.driveableRoadGridSize)}`
    ) ?? []) {
      const radius = segment.width / 2 + extraWidth;
      const a = { x: segment.a.x, z: segment.a.y };
      const b = { x: segment.b.x, z: segment.b.y };
      if (distanceToSegmentSquared(point.x, point.y, a, b) < radius * radius) return true;
    }
    return false;
  }

  /** Pieces of a polyline that stay clear of every carriageway (by `extraWidth` + clearance). */
  clipPolylineToDriveableRoads(points, extraWidth, { clearance = 0, excludeAreaKinds = null } = {}) {
    const visiblePaths = [];
    let visiblePath = [];
    const flush = () => {
      if (visiblePath.length > 1) visiblePaths.push(visiblePath);
      visiblePath = [];
    };

    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1];
      const b = points[index];
      const length = a.distanceTo(b);
      if (length < 0.01) continue;
      const steps = Math.max(1, Math.ceil(length / 0.5));
      for (let step = 0; step <= steps; step++) {
        const point = a.clone().lerp(b, step / steps);
        if ((excludeAreaKinds && this.isInsideContextArea(point, excludeAreaKinds)) ||
          this.pointOverlapsDriveableRoad(point, extraWidth + clearance)) {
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
      (type) => !NON_DRIVEABLE_WAY_TYPES.has(type),
      { rank: (way) => this.roadStyle(way.type).rank }
    );
    this.buildLevelNetworks();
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
      // Carriageways are one continuous surface built from the road network (addRoadSurface).
      if (!NON_DRIVEABLE_WAY_TYPES.has(way.type)) continue;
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
      // Paths: asphalt where tagged so, paving stones on pavements and paved surfaces, grit
      // (the gravel set) on everything else, untagged field and forest paths included.
      const textureSet = !isWalkable || surface === "asphalt" || (!surface && way.type === "cycleway")
        ? "road"
        : isSidewalk || PAVED_SURFACES.has(surface) ? "paving" : "gravel";
      const key = `${style.key}:${isSidewalk ? "sidewalk" : isWalkable ? "walkway" : "road"}:${color}:${textureSet}`;
      const rank = isWalkable ? Math.max(style.rank, AREA_RANKS.parking + 2) : style.rank;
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
        pathRuns.push({ points, raised: false, inContextArea: false });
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
            pathRun.raised ? ROAD_SURFACE_Y + KERB_HEIGHT : pathRun.inContextArea ? 0.16 : style.y,
            pathRun.raised ? KERB_HEIGHT : 0,
            0.6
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

  /** Colour of a carriageway's surface: its surface tag, otherwise its road class. */
  roadSurfaceColor(way) {
    return ROAD_SURFACES[String(way?.surface ?? "").toLowerCase()] ?? this.roadStyle(way?.type).color;
  }

  /**
   * The carriageway of the whole tile as one mesh: the union of all roads with rounded kerb
   * returns at every junction, extracted from the road network's distance field. Where roads
   * overlap the higher-class road's surface runs through; colours blend over half a metre.
   */
  addRoadSurface(surface) {
    const { vertices, triangles } = surface;
    if (!triangles.length) return;
    const positions = new Float32Array(vertices.length * 3);
    const normals = new Float32Array(vertices.length * 3);
    const uvs = new Float32Array(vertices.length * 2);
    const colors = new Float32Array(vertices.length * 3);
    const color = new THREE.Color();
    const colorCache = new Map();
    vertices.forEach((vertex, index) => {
      positions.set([vertex.x, ROAD_SURFACE_Y, vertex.z], index * 3);
      normals[index * 3 + 1] = 1;
      uvs.set([vertex.x / 5, vertex.z / 5], index * 2);
      let rgb = colorCache.get(vertex.way);
      if (!rgb) {
        color.setHex(this.roadSurfaceColor(vertex.way));
        rgb = [color.r, color.g, color.b];
        colorCache.set(vertex.way, rgb);
      }
      colors.set(rgb, index * 3);
    });
    // Triangles come counter-clockwise in (x, z), i.e. facing down: flip them to face up.
    const indices = new Uint32Array(triangles.length);
    for (let index = 0; index < triangles.length; index += 3) {
      indices[index] = triangles[index];
      indices[index + 1] = triangles[index + 2];
      indices[index + 2] = triangles[index + 1];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    const material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      ...this.textureSet("road"),
      roughness: 1,
    });
    material.normalScale.set(0.8, 0.8);
    material.userData.shader = "wet";
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = true;
    // Above land use and below walkways and markings.
    makeGroundLayer(mesh, GROUND_ORDER.road + ROAD_STYLES.major.rank + 0.5);
    this.scene.add(mesh);
  }

  /** Whether (x, z) is on a bridge carriageway at ground height: where a road runs onto a bridge. */
  isBridgeJoint(x, z) {
    if (this.levelNetworks?.get(0) === this.roadNetwork) return false;
    const sample = this.roadNetwork?.sample(x, z);
    if (!sample?.way?.bridge || sample.distance > 0) return false;
    const deck = this.terrain.bridgeHeightAt(x, z, wayLevel(sample.way));
    return deck === null || Math.abs(deck - this.heightAt(x, z)) < 0.8;
  }

  /** Whether the kerb line at an edge point of `way`'s carriageway gets a raised kerb. */
  hasKerb(way, outside) {
    if (!way || NO_KERB_WAY_TYPES.has(way.type) || (way.width ?? 4) > 18) return false;
    if (UNPAVED_SURFACES.has(String(way.surface ?? "").toLowerCase())) return false;
    return !this.isInsideContextArea(outside, OPEN_LANDSCAPE_AREA_KINDS);
  }

  /**
   * Kerbs along the edge of the carriageway surface. The kerb line is the very contour the
   * surface was cut from, so kerbs follow junction returns, islands and width changes exactly;
   * pieces of neighbouring tiles meet end to end on the tile border.
   */
  addRoadKerbs(surface, { simple = false } = {}) {
    const network = this.roadNetwork;
    const width = 0.16;
    const top = ROAD_SURFACE_Y + KERB_HEIGHT;
    const bevel = 0.03;
    const positions = [];
    // Outward normal from the distance field: the same on both sides of a tile border.
    const fieldNormal = (point) => {
      const e = 0.05;
      return normalize2(
        network.distance(point.x + e, point.z) - network.distance(point.x - e, point.z),
        network.distance(point.x, point.z + e) - network.distance(point.x, point.z - e)
      );
    };
    const quad = (a, b, c, d) => positions.push(...a, ...b, ...c, ...a, ...c, ...d);

    for (const edge of surface.edges) {
      // The far kerb (only its top face) is seen from 200 m and more: a coarser outline.
      let points = simplifyPolyline(edge.points, simple ? 0.2 : 0.02);
      if (edge.closed && points.length > 3) points = points.slice(0, -1);
      if (points.length < 2) continue;
      const count = points.length;
      // Road on the left of the edge direction, so outward is the right-hand normal.
      const normals = points.map((point, index) => {
        if (!edge.closed && (index === 0 || index === count - 1)) return fieldNormal(point);
        const previous = points[(index - 1 + count) % count];
        const next = points[(index + 1) % count];
        const a = normalize2(point.x - previous.x, point.z - previous.z);
        const b = normalize2(next.x - point.x, next.z - point.z);
        const miter = normalize2(a.z + b.z, -a.x - b.x);
        const scale = Math.min(1 / Math.max(miter.x * b.z - miter.z * b.x, 0.5), 2);
        return { x: miter.x * scale, z: miter.z * scale };
      });
      const kerbed = points.map((point, index) => this.hasKerb(point.way, {
        x: point.x + normals[index].x * 1.5,
        z: point.z + normals[index].z * 1.5,
      }) && !this.isBridgeJoint(point.x + normals[index].x * 0.6, point.z + normals[index].z * 0.6));
      const profile = (index) => {
        const p = points[index];
        const n = normals[index];
        if (simple) return [[p.x, top, p.z], [p.x + n.x * width, top, p.z + n.z * width]];
        return [
          [p.x, ROAD_SURFACE_Y - 0.02, p.z],
          [p.x, top - bevel, p.z],
          [p.x + n.x * bevel, top, p.z + n.z * bevel],
          [p.x + n.x * width, top, p.z + n.z * width],
          [p.x + n.x * width, 0, p.z + n.z * width],
        ];
      };
      const cap = (ring) => {
        if (simple) return;
        for (let k = 1; k < ring.length - 1; k++) positions.push(...ring[0], ...ring[k], ...ring[k + 1]);
      };
      const segmentCount = edge.closed ? count : count - 1;
      let previousProfile = null;
      for (let index = 0; index < segmentCount; index++) {
        const next = (index + 1) % count;
        if (!kerbed[index] || !kerbed[next]) {
          if (previousProfile) cap(previousProfile);
          previousProfile = null;
          continue;
        }
        const a = previousProfile ?? profile(index);
        if (!previousProfile) cap([...a].reverse());
        const b = profile(next);
        for (let k = 0; k < a.length - 1; k++) quad(a[k], b[k], b[k + 1], a[k + 1]);
        previousProfile = b;
      }
      if (previousProfile && !edge.closed) cap(previousProfile);
    }
    if (!positions.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, concreteMaterial({
      color: 0xbab5a8,
      roughness: 0.9,
      side: THREE.DoubleSide,
    }));
    mesh.receiveShadow = true;
    mesh.renderOrder = 8;
    // Far kerb: laid on the terrain every 16 m instead of every 2–4 m (drapeTile).
    if (simple) mesh.userData.drapeStep = 16;
    this.scene.add(mesh);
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
          if (this.roadNetwork?.inJunction(midX, midZ, way)) continue;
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
    // The first style (in roadStyleTypes order) listing the OSM highway type; paths otherwise.
    for (const [key, types] of Object.entries(WORLD.roadStyleTypes)) {
      if (types.has(type) && ROAD_STYLES[key]) return { key, ...ROAD_STYLES[key] };
    }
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

  /** A THREE.Shape from a local outer ring and local hole rings. */
  createLocalShape(points, holes = []) {
    const shape = new THREE.Shape();
    shape.moveTo(points[0].x, points[0].z);
    for (let i = 1; i < points.length; i++) shape.lineTo(points[i].x, points[i].z);
    shape.closePath();
    for (const hole of holes) {
      if (hole.length < 3) continue;
      const path = new THREE.Path();
      path.moveTo(hole[0].x, hole[0].z);
      for (let i = 1; i < hole.length; i++) path.lineTo(hole[i].x, hole[i].z);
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
      // Natural edges (forest, meadow, wetland, water…) wander instead of running straight.
      const warp = this.areaWarpAmplitude(area);
      const geometry = new THREE.ShapeGeometry(warp
        ? this.createLocalShape(warpRing(points, warp), (area.holes ?? []).map((hole) =>
          warpRing(hole.map((point) => this.geoToLocal(point.lon, point.lat)), warp)))
        : this.createShapeWithHoles(points, area.holes));
      geometry.rotateX(Math.PI / 2);
      geometry.translate(0, 0.018, 0);
      if (area.kind === "farmland") {
        const crop = fieldCrop(area.outline ?? points);
        const info = new Float32Array(geometry.attributes.position.count * 4);
        for (let i = 0; i < info.length; i += 4) info.set([crop.crop, crop.dirX, crop.dirZ, crop.seed], i);
        geometry.setAttribute("fieldInfo", new THREE.Float32BufferAttribute(info, 4));
      }
      if (!geometries.has(key)) geometries.set(key, { kind: area.kind, parts: [] });
      geometries.get(key).parts.push(geometry);
      // Ragged edge: a strip around the whole polygon (and into its holes) that the shader
      // frays into clumps. Edges belong to the tile holding their midpoint, as for banks;
      // a hole's edges clipped onto the tile border get none.
      const fringeWidth = WORLD.areaEdgeFringe?.[area.kind] ?? 0;
      if (fringeWidth > 0) {
        geometry.setAttribute("fringe", new THREE.Float32BufferAttribute(new Float32Array(geometry.attributes.position.count), 1));
        const rect = this.tileRect;
        const inside = (x, z) => !rect || (x > rect.minX + 0.01 && x < rect.maxX - 0.01 && z > rect.minZ + 0.01 && z < rect.maxZ - 0.01);
        const quads = [
          ...polygonEdgeStrip(warpRing(area.outline ?? points, warp), -fringeWidth, (x, z) => this.isInTile(x, z)),
          ...(area.holes ?? []).flatMap((hole) =>
            polygonEdgeStrip(warpRing(hole.map((point) => this.geoToLocal(point.lon, point.lat)), warp), fringeWidth, inside)),
        ];
        if (quads.length > 0) geometries.get(key).parts.push(fringeStripGeometry(quads));
        geometries.get(key).fringe = true;
      }
      if (area.sport) {
        sportDetails.push({ sport: area.sport.toLowerCase(), points, center, lit: area.lit === "yes" });
      }
    }

    for (const { kind, parts, fringe } of geometries.values()) {
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      if (!geometry) continue;
      const rank = AREA_RANKS[kind] ?? 1;
      const lawn = TEXTURED_AREA_KINDS.has(kind);
      const farmland = kind === "farmland";
      const texture = lawn ? "lawn" : kind === "water" || farmland ? null : AREA_TEXTURES[kind] ?? null;
      const material = new THREE.MeshStandardMaterial({
        color: lawn ? LAWN_TINTS[kind] ?? 0xffffff : farmland ? 0xffffff : AREA_COLORS[kind],
        ...(texture ? this.textureSet(texture) : {}),
        roughness: 1,
        side: THREE.DoubleSide,
      });
      if (texture === "lawn") material.userData.shader = "ground";
      else if (texture) {
        material.userData.shader = "wet";
        // Road, paving and gravel sets span 5 m, like on roads and paths (the lawn spans 1 m).
        const uv = geometry.attributes.uv;
        for (let index = 0; uv && index < uv.count; index++) uv.setXY(index, uv.getX(index) / 5, uv.getY(index) / 5);
      }
      // Crops, rows and tramlines are drawn by the field shader from per-vertex field info.
      if (farmland) material.userData.shader = "field";
      if (kind === "water") makeWaterMaterial(material, false);
      if (fringe && material.userData.shader) material.userData.shaderParams = { ...material.userData.shaderParams, fringe: true };
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      makeGroundLayer(mesh, (kind === "water" ? GROUND_ORDER.water : GROUND_ORDER.area) + rank);
      this.scene.add(mesh);
    }
    this.addSportDetails(sportDetails);
    this.addAreaEdgeStrips(areas);
  }

  /**
   * Strips along the real edges of whole polygons: grassy margins (miedze) inside fields and
   * muddy banks around ponds. An edge belongs to the tile holding its midpoint, so strips of
   * fields crossing tile borders are drawn exactly once.
   */
  addAreaEdgeStrips(areas) {
    const seen = new Set();
    const strips = { margin: [], bank: [] };
    for (const area of areas) {
      const type = area.kind === "farmland" ? "margin" : area.kind === "water" ? "bank" : null;
      if (!type || !area.outline || seen.has(area.outline)) continue;
      seen.add(area.outline);
      // Margins run inside the field; banks outside the water (the shore).
      const width = type === "margin" ? WORLD.fieldMarginWidth : 3;
      // The bank follows the shore as drawn (warped like the water area itself).
      const outline = warpRing(area.outline, this.areaWarpAmplitude(area));
      strips[type].push(...polygonEdgeStrip(outline, type === "margin" ? width : -width, (x, z) => this.isInTile(x, z)));
    }
    if (strips.margin.length > 0) {
      const mesh = new THREE.Mesh(stripGeometry(strips.margin), new THREE.MeshStandardMaterial({
        color: 0xe4ead0,
        ...this.textureSet("lawn"),
        roughness: 1,
        side: THREE.DoubleSide,
      }));
      mesh.material.userData.shader = "ground";
      mesh.receiveShadow = true;
      makeGroundLayer(mesh, GROUND_ORDER.area + AREA_RANKS.farmland + 0.5);
      this.scene.add(mesh);
    }
    if (strips.bank.length > 0) {
      // Wet mud at the waterline fading into the grass (vertex alpha 1 → 0).
      const mesh = new THREE.Mesh(stripGeometry(strips.bank, true), new THREE.MeshStandardMaterial({
        color: 0x6f6448,
        vertexColors: true,
        transparent: true,
        roughness: 0.75,
        side: THREE.DoubleSide,
      }));
      mesh.material.userData.shader = "ground";
      mesh.receiveShadow = true;
      makeGroundLayer(mesh, GROUND_ORDER.water - 0.5);
      this.scene.add(mesh);
    }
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

  /**
   * Floor level of a building: the highest ground under its walls, so no wall sinks into the
   * slope (the painted ground cannot hide it); a plinth covers the lower side.
   */
  buildingBase(footprint) {
    if (this.terrain.flat) return 0;
    let high = -Infinity;
    for (const point of footprint) high = Math.max(high, this.heightAt(point.x, point.z));
    return Number.isFinite(high) ? high : 0;
  }

  /**
   * Plinth (cokół) quads under the walls of a levelled building, down into the ground, wound
   * to face outwards. Returns the triangle positions (also used as the plinth collider).
   */
  plinthPositions(footprint, base) {
    if (this.terrain.flat) return [];
    const positions = [];
    for (let index = 0; index < footprint.length; index++) {
      const a = footprint[index];
      const b = footprint[(index + 1) % footprint.length];
      const groundA = this.heightAt(a.x, a.z);
      const groundB = this.heightAt(b.x, b.z);
      if (base - Math.min(groundA, groundB) < 0.04) continue;
      const top = base + 0.06;
      const length = Math.hypot(b.x - a.x, b.z - a.z);
      if (length < 0.05) continue;
      // Triangles (a, b, b-low) face (dz, -dx); flip them when that is the inside.
      const probeX = (a.x + b.x) / 2 + ((b.z - a.z) / length) * 0.05;
      const probeZ = (a.z + b.z) / 2 - ((b.x - a.x) / length) * 0.05;
      const quad = [
        [a.x, top, a.z], [b.x, top, b.z], [b.x, groundB - 0.2, b.z],
        [a.x, top, a.z], [b.x, groundB - 0.2, b.z], [a.x, groundA - 0.2, a.z],
      ];
      if (pointInPolygon(probeX, probeZ, footprint)) {
        [quad[1], quad[2]] = [quad[2], quad[1]];
        [quad[4], quad[5]] = [quad[5], quad[4]];
      }
      for (const vertex of quad) positions.push(...vertex);
    }
    return positions;
  }

  /** The one material every building part shares (see the `building` shader patch). */
  buildingMaterial() {
    if (!this.sharedBuildingMaterial) {
      const material = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        ...this.textureSet("facade"),
        vertexColors: true,
        roughness: 1,
      });
      // Walls are closed and roofs get an underside, so only front faces are drawn; shadows
      // keep both sides as before (thin parts like parapets must still cast).
      material.shadowSide = THREE.DoubleSide;
      material.userData.shader = "building";
      material.userData.shaderParams = { textures: { uRoofMap: "roof", uRoofNormal: "roofNormal", uRoofRough: "roofRough" } };
      this.sharedBuildingMaterial = material;
    }
    return this.sharedBuildingMaterial;
  }

  /** Box-shaped part (door, chimney, balcony slab, awning…) as a building part. */
  buildingBox({ size, position, angle = 0, color, kind = SURFACE.plain, sub = 0, faces = null }) {
    const geometry = new THREE.BoxGeometry(size[0], size[1], size[2]);
    // `faces`: only these sides (+x, -x, +y, -y, +z, -z = 0–5), for panels and parts against a wall.
    if (faces) {
      const index = geometry.index.array;
      const kept = [];
      for (const face of faces) for (let i = face * 6; i < face * 6 + 6; i++) kept.push(index[i]);
      geometry.setIndex(kept);
      geometry.clearGroups();
    }
    geometry.applyMatrix4(new THREE.Matrix4().compose(
      new THREE.Vector3(...position),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), angle),
      new THREE.Vector3(1, 1, 1)
    ));
    return asBuildingPart(geometry, { kind, color, sub });
  }

  /** Merges building parts into one mesh with the shared building material. */
  addBuildingMesh(parts, name) {
    if (!parts.length) return null;
    const merged = mergeGeometries(parts.map(trimBuildingPart), false);
    for (const part of parts) part.dispose();
    if (!merged) return null;
    // Parts are non-indexed so they merge; shared corners are welded back (about a third fewer vertices).
    const geometry = indexBuildingGeometry(merged);
    const mesh = new THREE.Mesh(geometry, this.buildingMaterial());
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
    return mesh;
  }

  /**
   * Counts buildings of at least 7 m within 60 m of a point (among the tile's and its
   * neighbours' buildings): tells a compact old town from a lone tall building.
   */
  denseBuildingCounter() {
    const cell = 60;
    const grid = new Map();
    for (const building of this.mapBuildings ?? []) {
      if ((building.height ?? 0) < 7 || !building.points?.length) continue;
      let x = 0;
      let z = 0;
      for (const point of building.points) {
        const local = this.geoToLocal(point.lon, point.lat);
        x += local.x / building.points.length;
        z += local.z / building.points.length;
      }
      const key = `${Math.floor(x / cell)}:${Math.floor(z / cell)}`;
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(x, z);
    }
    return (center) => {
      let count = 0;
      const cx = Math.floor(center.x / cell);
      const cz = Math.floor(center.z / cell);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = grid.get(`${cx + dx}:${cz + dz}`);
          if (!list) continue;
          for (let index = 0; index < list.length; index += 2) {
            if (Math.hypot(list[index] - center.x, list[index + 1] - center.z) < 60) count++;
          }
        }
      }
      return count;
    };
  }

  addBuildings(buildings) {
    const chunks = new Map();
    const chunkAt = (x, z) => {
      const key = chunkKeyFor(x, z);
      if (!chunks.has(key)) chunks.set(key, { walls: [], parts: [], boxes: [], detailBoxes: [], fixed: [] });
      return chunks.get(key);
    };
    // A building stands level: everything made for it is raised to its floor (buildingBase),
    // and a plinth fills the gap to lower ground along its walls (already at ground height).
    const plinthColliders = [];
    let levelling = null;
    const flushLevel = () => {
      if (levelling?.base) {
        const { chunk, base, counts, signs } = levelling;
        for (const [key, list] of Object.entries(chunk)) {
          if (key === "fixed") continue;
          for (const item of list.slice(counts[key])) {
            if (item.isBufferGeometry) item.translate(0, base, 0);
            else item.position[1] += base;
          }
        }
        for (const sign of this.pendingShopSigns?.slice(signs) ?? []) sign.y += base;
      }
      levelling = null;
    };
    const denseAround = this.denseBuildingCounter();
    this.buildingStyles = new Map();
    for (const building of buildings) {
      flushLevel();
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
      const chunk = chunkAt(center.x, center.z);
      const base = this.buildingBase(footprint);
      levelling = {
        chunk,
        base,
        counts: Object.fromEntries(Object.entries(chunk).map(([key, list]) => [key, list.length])),
        signs: this.pendingShopSigns?.length ?? 0,
      };
      const kind = building.kind ?? "yes";
      const id = building.id ?? 1;
      const massing = this.buildingMassing(building, kind, footprint);
      const area = Math.abs(signedFootprintArea(footprint));
      const style = buildingStyle(building, kind, { house: massing.house, shed: massing.shed, area, dense: denseAround(center) });
      this.buildingStyles.set(id, style);
      const walls = this.buildWallGeometry(footprint, { ...building, parapet: massing.parapet }, style, kind);
      if (!walls) continue;
      chunk.walls.push(walls);
      const plinth = this.plinthPositions(footprint, base);
      if (plinth.length) {
        plinthColliders.push(...plinth);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(plinth, 3));
        geometry.computeVertexNormals();
        chunk.fixed.push(asBuildingPart(geometry, { kind: SURFACE.plinth, color: shadeColor(style.wall, 0.55, 0x777777, 0.35) }));
      }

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
          const winding = Math.sign(signedFootprintArea(footprint)) || 1;
          const outwardX = winding * dz / length;
          const outwardZ = winding * -dx / length;
          const awningColor = {
            supermarket: 0x668a5a,
            bakery: 0xb98b55,
            clothes: 0x7f698d,
            convenience: 0x8d7a58,
            pharmacy: 0x6e9c76,
            butcher: 0x9a4a42,
            hairdresser: 0x4e6e8e,
          }[building.shop] ?? [0x8a8a78, 0x7a4a42, 0x3f5f78, 0x5f7a4a][Math.floor(deterministicUnit(id + 61) * 4)];
          const angle = -Math.atan2(dz, dx);
          const midX = (longestEdge.a.x + longestEdge.b.x) / 2;
          const midZ = (longestEdge.a.z + longestEdge.b.z) / 2;
          const frontWidth = Math.min(length * 0.72, 5);
          const awningY = Math.min(style.storey - 0.45, 3.1);
          // A striped awning over the shop windows the facade shader draws.
          chunk.detailBoxes.push(
            { size: [frontWidth, 0.06, 1.1], position: [midX + outwardX * 0.58, awningY, midZ + outwardZ * 0.58], angle, color: awningColor, kind: SURFACE.awning },
            { size: [frontWidth, 0.28, 0.04], position: [midX + outwardX * 1.12, awningY - 0.15, midZ + outwardZ * 1.12], angle, color: awningColor, kind: SURFACE.awning }
          );
          if (building.name) {
            const signWidth = Math.min(frontWidth, Math.max(1.6, building.name.length * 0.24 + 0.5));
            this.pendingShopSigns?.push({
              text: building.name,
              width: signWidth,
              x: midX + outwardX * 0.2,
              y: awningY + 0.55,
              z: midZ + outwardZ * 0.2,
              angle: angle + Math.PI,
              seed: id,
            });
          }
        }
      }
      if (RESIDENTIAL_KINDS.has(kind) && building.height >= 4 && !style.shopfront) {
        // Exactly one front door, centred on the longest wall, with a small canopy on houses.
        let doorEdgeIndex = -1;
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
          const [doorWidth, doorHeight] = style.archetype === "tenement" ? [1.3, 2.6]
            : style.archetype === "block" ? [1.4, 2.3] : [1.0, 2.1];
          const midX = (a.x + b.x) / 2;
          const midZ = (a.z + b.z) / 2;
          const angle = Math.atan2(-dz, dx);
          chunk.detailBoxes.push({
            size: [doorWidth, doorHeight, 0.14],
            position: [midX + outwardX * 0.07, 0.03 + doorHeight / 2, midZ + outwardZ * 0.07],
            angle,
            color: style.door,
            kind: SURFACE.door,
          });
          if (style.archetype === "house" && deterministicUnit(id + 87) < 0.55 || style.archetype === "block") {
            const depth = style.archetype === "block" ? 1.4 : 0.8;
            chunk.detailBoxes.push({
              size: [doorWidth + (style.archetype === "block" ? 1.6 : 0.6), 0.1, depth],
              position: [midX + outwardX * depth / 2, doorHeight + 0.3, midZ + outwardZ * depth / 2],
              angle,
              color: style.archetype === "block" ? 0xb5b2aa : shadeColor(style.roof, 0.9),
            });
          }
        }
      }

      const pitchedRoof = massing.roofShape !== "flat" && !building.holes?.length
        ? this.createCompoundRoof(footprint, building.height + 0.065, building.roofHeight ?? null, massing.roofShape, {
            overhang: massing.overhang,
            pitch: massing.pitch,
          })
        : null;
      const cover = pitchedRoof
        ? (style.roofCover <= ROOF.metal ? style.roofCover : ROOF.metal)
        : (style.roofCover >= ROOF.membrane ? style.roofCover : ROOF.membrane);
      const roofColor = roofColorFor(style, cover, id);
      if (pitchedRoof) {
        if (massing.overhang > 0) {
          // Underside of the eaves (painted boards), seen from the street.
          const soffit = flipBuildingTriangles(pitchedRoof.roof.clone()).translate(0, -0.04, 0);
          chunk.parts.push(asBuildingPart(soffit, {
            kind: SURFACE.plain,
            color: deterministicUnit(id + 97) < 0.5 ? 0xe6e1d6 : 0x6b5442,
          }));
        }
        chunk.parts.push(asBuildingPart(pitchedRoof.roof, { kind: SURFACE.roof, color: roofColor, sub: cover }));
        chunk.parts.push(this.gableFacade(pitchedRoof.gables, footprint, style, building));
        const ridge = pitchedRoof.ridge;
        const ridgeLength = Math.hypot(ridge.b[0] - ridge.a[0], ridge.b[2] - ridge.a[2]);
        if (ridgeLength > 0.6 && cover === ROOF.tiles) {
          chunk.boxes.push({
            size: [ridgeLength + 0.2, 0.13, 0.28],
            position: [(ridge.a[0] + ridge.b[0]) / 2, pitchedRoof.ridgeY + 0.03, (ridge.a[2] + ridge.b[2]) / 2],
            angle: -Math.atan2(ridge.b[2] - ridge.a[2], ridge.b[0] - ridge.a[0]),
            color: shadeColor(roofColor, 0.78),
          });
        }
        if (style.solar) {
          const panels = this.solarPanels(pitchedRoof.planes ?? [], id);
          if (panels) chunk.parts.push(panels);
        }
      } else {
        const roof = orientBuildingTrianglesUp(new THREE.ShapeGeometry(shape).rotateX(Math.PI / 2));
        roof.translate(0, building.height + 0.065, 0);
        chunk.parts.push(asBuildingPart(roof, { kind: SURFACE.roof, color: roofColor, sub: cover }));
        if (massing.parapet > 0) {
          chunk.parts.push(this.parapetInside(footprint, building.height + 0.065, building.height + 0.03 + massing.parapet,
            shadeColor(style.wall, 0.86)));
        }
      }

      if (!pitchedRoof && (String(building.roofMaterial ?? "").toLowerCase() === "tar_paper" || massing.parapet > 0)) {
        // Coping on top of the parapet / membrane seams along the edges.
        const seamColor = massing.parapet > 0 ? shadeColor(style.accent ?? style.wall, 1.0, 0xb9b5ab, 0.6) : shadeColor(roofColor, 0.85);
        for (let edge = 0; edge < footprint.length; edge++) {
          const a = footprint[edge];
          const b = footprint[(edge + 1) % footprint.length];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const length = Math.hypot(dx, dz);
          if (length < 1.5) continue;
          chunk.detailBoxes.push({
            size: [length + 0.12, massing.parapet > 0 ? 0.07 : 0.018, massing.parapet > 0 ? 0.3 : 0.035],
            position: [(a.x + b.x) / 2, building.height + massing.parapet + 0.065, (a.z + b.z) / 2],
            angle: -Math.atan2(dz, dx),
            color: seamColor,
          });
        }
      }
      if (!pitchedRoof) this.addRooftopStructures(chunk.boxes, footprint, building, massing, style.wall);
      if (massing.balconies && style.balconies) this.addBalconies(chunk.detailBoxes, footprint, building, style);

      if ((RESIDENTIAL_KINDS.has(kind) || style.archetype === "tenement") && building.height >= 4.5 &&
        deterministicUnit(id) > (style.archetype === "tenement" ? 0.2 : 0.5) && pitchedRoof?.shape !== "skillion") {
        const chimneyHeight = 0.55 + deterministicUnit(id + 41) * 0.55;
        let chimney = null;
        if (pitchedRoof) {
          // Through the roof next to the ridge, a quarter of the way along it.
          const t = deterministicUnit(id + 59) < 0.5 ? 0.28 : 0.72;
          const [ax, , az] = pitchedRoof.ridge.a;
          const [bx, , bz] = pitchedRoof.ridge.b;
          const total = chimneyHeight + 0.9;
          chimney = { x: ax + (bx - ax) * t, y: pitchedRoof.ridgeY - 0.9 + total / 2, z: az + (bz - az) * t, height: total };
        } else if (pointInPolygon(center.x, center.z, footprint)) {
          chimney = {
            x: center.x,
            y: building.height + massing.parapet + 0.065 + chimneyHeight / 2,
            z: center.z,
            height: chimneyHeight,
          };
        }
        if (chimney) {
          chunk.boxes.push(
            { size: [0.58, chimney.height, 0.58], position: [chimney.x, chimney.y, chimney.z], color: style.chimney },
            { size: [0.72, 0.1, 0.72], position: [chimney.x, chimney.y + chimney.height / 2 + 0.05, chimney.z], color: shadeColor(style.chimney, 0.7) }
          );
        }
      }
    }
    flushLevel();

    // Church and castle towers join the building mesh of the chunk they stand in.
    const towers = [];
    this.addChurchTowers(buildings, towers);
    this.addCastleTowers(buildings, towers);
    for (const { part, x, z } of towers) chunkAt(x, z).fixed.push(part);

    if (plinthColliders.length) {
      this.physics?.addTrimesh?.(
        new Float32Array(plinthColliders),
        Uint32Array.from({ length: plinthColliders.length / 3 }, (_, index) => index),
        { friction: 0.1, restitution: 0 }
      );
    }
    for (const chunk of chunks.values()) {
      if (chunk.walls.length) {
        // The physics sink is RAPIER on the main thread and a recorder inside the tile worker.
        let total = 0;
        for (const wall of chunk.walls) total += wall.attributes.position.array.length;
        const positions = new Float32Array(total);
        let offset = 0;
        for (const wall of chunk.walls) {
          positions.set(wall.attributes.position.array, offset);
          offset += wall.attributes.position.array.length;
        }
        this.physics?.addTrimesh?.(positions, Uint32Array.from({ length: total / 3 }, (_, index) => index), {
          friction: 0.1,
          restitution: 0,
        });
      }
      // Everything seen from afar in one draw: walls, gables, roofs, plinths, chimneys, roof
      // housings, ridges and solar panels. Doors, balconies, awnings and copings are near-only.
      this.addBuildingMesh([
        ...chunk.walls, ...chunk.parts, ...chunk.fixed, ...chunk.boxes.map((box) => this.buildingBox(box)),
      ], "buildings");
      this.asDetail(() => this.addBuildingMesh(chunk.detailBoxes.map((box) => this.buildingBox(box)), "buildingDetails"));
    }
  }

  /**
   * Gable (and skillion side) walls of a pitched roof with the wall attributes of the facade:
   * metres along each wall plane, outward winding, and an attic window on tall gables.
   */
  gableFacade(gables, footprint, style, building) {
    const source = gables.index ? gables.toNonIndexed() : gables;
    const positions = Array.from(source.attributes.position.array);
    if (source !== gables) source.dispose();
    gables.dispose();
    const center = pointsCenter(footprint);
    const eave = building.height + 0.065;
    const triangles = [];
    const planes = new Map();
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const normal = new THREE.Vector3();
    for (let index = 0; index + 8 < positions.length; index += 9) {
      a.fromArray(positions, index);
      b.fromArray(positions, index + 3);
      c.fromArray(positions, index + 6);
      normal.subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
      normal.y = 0;
      if (normal.lengthSq() < 1e-8) continue;
      normal.normalize();
      const middleX = (a.x + b.x + c.x) / 3 - center.x;
      const middleZ = (a.z + b.z + c.z) / 3 - center.z;
      let vertices = [a.toArray(), b.toArray(), c.toArray()];
      if (normal.x * middleX + normal.z * middleZ < 0) {
        normal.negate();
        vertices = [vertices[0], vertices[2], vertices[1]];
      }
      const tx = -normal.z;
      const tz = normal.x;
      const key = `${Math.round(normal.x * 40)}:${Math.round(normal.z * 40)}:${Math.round((normal.x * a.x + normal.z * a.z) * 4)}`;
      if (!planes.has(key)) planes.set(key, { min: Infinity, max: -Infinity, top: -Infinity });
      const plane = planes.get(key);
      for (const [x, y, z] of vertices) {
        const t = x * tx + z * tz;
        plane.min = Math.min(plane.min, t);
        plane.max = Math.max(plane.max, t);
        plane.top = Math.max(plane.top, y);
      }
      triangles.push({ vertices, normal: normal.clone(), plane });
    }
    const geometry = new THREE.BufferGeometry();
    const out = { position: [], normal: [], uv: [], facade: [] };
    const seed = Math.floor(deterministicUnit(building.id ?? 1) * 997);
    const windows = style.windows && ["house", "tenement", "public", "block"].includes(style.archetype);
    for (const { vertices, normal: n, plane } of triangles) {
      const attic = windows && plane.top - eave >= 2.5 && plane.max - plane.min >= 3;
      const flags = style.material + (attic ? 8 + 64 : 0);
      for (const [x, y, z] of vertices) {
        const t = x * -n.z + z * n.x - plane.min;
        out.position.push(x, y, z);
        out.normal.push(n.x, 0, n.z);
        out.uv.push(t, y);
        out.facade.push(t, plane.max - plane.min, seed, flags);
      }
    }
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(out.position, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(out.normal, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(out.uv, 2));
    geometry.setAttribute("facade", new THREE.Float32BufferAttribute(out.facade, 4));
    this.setFacadeConstants(geometry, style, building.height);
    return geometry;
  }

  /** Per-building wall attributes that do not change along the wall. */
  setFacadeConstants(geometry, style, height) {
    const count = geometry.attributes.position.count;
    const color = new THREE.Color(style.wall);
    const accent = new THREE.Color(style.accent ?? style.wall);
    const fill = (size, values) => {
      const array = new Float32Array(count * size);
      for (let index = 0; index < count; index++) array.set(values, index * size);
      return new THREE.Float32BufferAttribute(array, size);
    };
    geometry.setAttribute("color", fill(3, [color.r, color.g, color.b]));
    geometry.setAttribute("accent", fill(4, [accent.r, accent.g, accent.b, style.storey]));
    geometry.setAttribute("surface", fill(4, [SURFACE.wall, style.trim, style.ornament, style.window]));
    geometry.setAttribute("windowParams", fill(4, [style.spacing, style.windowWidth, style.windowHeight, height]));
  }

  /** Inner face of a parapet around a flat roof (seen from above), wound to face inwards. */
  parapetInside(footprint, bottom, top, color) {
    const positions = [];
    for (let index = 0; index < footprint.length; index++) {
      const a = footprint[index];
      const b = footprint[(index + 1) % footprint.length];
      const length = Math.hypot(b.x - a.x, b.z - a.z);
      if (length < 0.05) continue;
      // Triangle (a-low, b-low, b-high) faces (-dz, dx): keep it when that points inside.
      const probeX = (a.x + b.x) / 2 - ((b.z - a.z) / length) * 0.05;
      const probeZ = (a.z + b.z) / 2 + ((b.x - a.x) / length) * 0.05;
      const quad = [[a.x, bottom, a.z], [b.x, bottom, b.z], [b.x, top, b.z], [a.x, bottom, a.z], [b.x, top, b.z], [a.x, top, a.z]];
      if (!pointInPolygon(probeX, probeZ, footprint)) {
        [quad[1], quad[2]] = [quad[2], quad[1]];
        [quad[4], quad[5]] = [quad[5], quad[4]];
      }
      for (const vertex of quad) positions.push(...vertex);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    return asBuildingPart(geometry, { kind: SURFACE.plain, color });
  }

  /**
   * A rack of solar modules on the roof plane facing most to the south (or east/west), kept
   * clear of the eaves, ridge and hips. `planes` are [eave start, eave end, ridge end, ridge start].
   */
  solarPanels(planes, seed) {
    let best = null;
    for (const corners of planes) {
      const [e0, e1, r1, r0] = corners.map((point) => new THREE.Vector3(...point));
      const along = new THREE.Vector3().subVectors(e1, e0);
      const eaveLength = along.length();
      if (eaveLength < 3) continue;
      along.normalize();
      const up = new THREE.Vector3().subVectors(r0, e0);
      const slope = up.clone().addScaledVector(along, -up.dot(along));
      const slopeLength = slope.length();
      if (slopeLength < 2.5) continue;
      slope.normalize();
      const normal = new THREE.Vector3().crossVectors(along, slope);
      const flipped = normal.y < 0;
      if (flipped) normal.negate();
      const score = normal.z + Math.abs(normal.x) * 0.35;
      if (score < 0.25 || (best && best.score >= score)) continue;
      best = { score, e0, along, slope, normal, flipped, eaveLength, slopeLength,
        r0u: new THREE.Vector3().subVectors(r0, e0).dot(along), r1u: new THREE.Vector3().subVectors(r1, e0).dot(along) };
    }
    if (!best) return null;
    const { e0, along, slope, normal, flipped, eaveLength, slopeLength, r0u, r1u } = best;
    const f0 = 0.55 / slopeLength;
    const f1 = 1 - 0.45 / slopeLength;
    if (f1 - f0 < 0.3) return null;
    const left = (f) => r0u * f;
    const right = (f) => eaveLength + (r1u - eaveLength) * f;
    const uLeft = Math.max(left(f0), left(f1)) + 0.35;
    const uRight = Math.min(right(f0), right(f1)) - 0.35;
    let columns = Math.min(12, Math.floor((uRight - uLeft) / 1.02));
    const rows = Math.min(3, Math.floor(((f1 - f0) * slopeLength) / 1.72));
    columns = Math.max(2, Math.round(columns * (0.55 + 0.45 * deterministicUnit(seed + 131))));
    if (rows < 1 || columns * rows < 4 || columns * 1.02 > uRight - uLeft) return null;
    const width = columns * 1.02;
    const height = rows * 1.72;
    const u0 = (uLeft + uRight) / 2 - width / 2;
    const s0 = f0 * slopeLength + ((f1 - f0) * slopeLength - height) * 0.35;
    const at = (u, s) => e0.clone().addScaledVector(along, u0 + u).addScaledVector(slope, s0 + s).addScaledVector(normal, 0.09);
    let quad = [[at(0, 0), 0, 0], [at(width, 0), width, 0], [at(width, height), width, height],
      [at(0, 0), 0, 0], [at(width, height), width, height], [at(0, height), 0, height]];
    if (flipped) quad = [quad[0], quad[2], quad[1], quad[3], quad[5], quad[4]];
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(quad.flatMap(([point]) => point.toArray()), 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(quad.flatMap(([, u, v]) => [u, v]), 2));
    geometry.computeVertexNormals();
    return asBuildingPart(geometry, { kind: SURFACE.solar, color: 0x223044 });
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
        color: shadeColor(facadeColor, 0.92 + rand(313 + index) * 0.12),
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
  addBalconies(target, footprint, building, style) {
    const id = building.id ?? 1;
    const rand = (salt) => deterministicUnit(id + salt);
    const winding = Math.sign(signedFootprintArea(footprint)) || 1;
    // The same window grid as the facade shader: equal cells, a window centred in each.
    const storeyHeight = style.storey;
    const floors = Math.max(1, Math.floor((building.height + 0.3) / storeyHeight));
    const everyOther = rand(211) < 0.45;
    const depth = 0.9 + rand(213) * 0.5;
    const railingColor = [0x4a4f52, style.accent ?? style.wall, 0xd8d4c9, 0x6f7f86, style.accent ?? 0x6f7f86][Math.floor(rand(219) * 5)];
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
      const columns = Math.max(1, Math.floor((length - 1) / style.spacing));
      const cell = length / columns;
      const width = Math.min(cell * 0.85, 2.8);
      for (let column = 0; column < columns; column++) {
        if (everyOther && column % 2 === 1) continue;
        for (let storey = 1; storey < floors; storey++) {
          const middle = storey * storeyHeight + 0.9 + style.windowHeight / 2;
          if (middle + style.windowHeight / 2 >= building.height - 0.2 || count > 80) continue;
          count++;
          const floorY = storey * storeyHeight + 0.02;
          const cx = a.x + dirX * (column + 0.5) * cell;
          const cz = a.z + dirZ * (column + 0.5) * cell;
          const at = (out) => [cx + outX * out, cz + outZ * out];
          const [sx, sz] = at(depth / 2);
          // Local +z points into the wall when the footprint winds counter-clockwise: the slab
          // has no face there, and the railings are just their two large sides.
          const slabFaces = winding > 0 ? [0, 1, 2, 3, 5] : [0, 1, 2, 3, 4];
          target.push({ size: [width, 0.16, depth], position: [sx, floorY, sz], angle, color: slabColor, faces: slabFaces });
          const [fx, fz] = at(depth - 0.03);
          target.push({ size: [width, 1.0, 0.06], position: [fx, floorY + 0.58, fz], angle, color: railingColor, faces: [4, 5] });
          for (const side of [-1, 1]) {
            const [px, pz] = at(depth / 2);
            target.push({
              size: [0.06, 1.0, depth],
              position: [px + dirX * side * (width / 2 - 0.03), floorY + 0.58, pz + dirZ * side * (width / 2 - 0.03)],
              angle,
              color: railingColor,
              faces: [0, 1],
            });
          }
        }
      }
    }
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
    // Main roof planes as [eave start, eave end, ridge end, ridge start] (for solar panels).
    const planes = [];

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
      planes.push([low, lowB, highB, high]);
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
      planes.push(
        [toVertex(u0, v0, eaveY - dropFront), toVertex(u1, v0, eaveY - dropFront), r1, r0],
        [toVertex(u1, v1, eaveY - dropBack), toVertex(u0, v1, eaveY - dropBack), r0, r1]
      );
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
        if (shape !== "pyramidal") planes.push([corner(u0, v0), corner(u1, v0), r1, r0], [corner(u1, v1), corner(u0, v1), r0, r1]);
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
    return { roof, gables, ridgeY, ridge, shape, planes };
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
    return { roof, gables, ridgeY: main.ridgeY, ridge: main.ridge, shape: main.shape, planes: roofs.flatMap((entry) => entry.planes) };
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
      return { ...point, scale: tree.scale ?? 1, leafType, species, seed: index + 1 };
    });
    // Every tree — mapped or generated — is one of the two GLB models (oak or pine).
    // No tree stands in a pond or a river: mapped ones only need dry ground, generated ones
    // (forests over a pond, park rows, garden trees) also keep clear of the bank.
    const clearance = WORLD.treeWaterClearance;
    const allTrees = [
      ...mappedTrees.filter((tree) => !this.isWaterAt(tree.x, tree.z)),
      ...[...this.generateForestTrees(areas, validTrees), ...(this.pendingGardenTrees ?? [])]
        .filter((tree) => !this.isWaterAt(tree.x, tree.z, clearance)),
    ];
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
      material.userData.shaderParams = { frames: 8, deciduous: species === "oak" };
      impostors[species] = {
        geometry: new THREE.PlaneGeometry(bounds.width, bounds.height).translate(0, bounds.centerY, 0),
        material,
      };
    }
    const detailedTrees = new Map();
    const dummy = new THREE.Object3D();
    for (const tree of allTrees) {
      const leafType = String(tree.leafType ?? "").toLowerCase();
      const treeSpecies = /needle|evergreen/.test(leafType) ||
        /pine|spruce|fir|larch/.test(String(tree.species ?? "").toLowerCase()) ||
        (leafType === "" && deterministicUnit(tree.seed) > 0.68)
        ? "pine"
        : "oak";
      const key = chunkKeyFor(tree.x, tree.z);
      if (!detailedTrees.has(key)) detailedTrees.set(key, { oak: [], pine: [] });
      const baseScale = (treeSpecies === "pine" ? 2.05 : 3.08) * (tree.scale ?? 1);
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

    // One instance batch per species and chunk: the tree system (foliage.js) on the main
    // thread draws near trees from the GLB parts and far ones as impostor cards from it.
    for (const speciesTrees of detailedTrees.values()) {
      for (const species of ["oak", "pine"]) {
        const placements = speciesTrees[species].sort((a, b) => a.priority - b.priority);
        if (placements.length === 0) continue;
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
        this.registerTreeBatch(card, { capacity: placements.length, castsShadows: false, species });
      }
    }
  }

  /**
   * Tree meshes are instanced with the instances sorted by a random priority, so lowering
   * `count` thins every batch evenly. The batch info travels in userData across the worker.
   */
  registerTreeBatch(mesh, batch = mesh.userData.treeBatch) {
    mesh.userData.treeBatch = batch;
    if (this.treeSystem && batch.species) {
      this.treeSystem.register(mesh);
      return;
    }
    this.treeBatches ??= new Set();
    this.treeBatches.add(mesh);
    this.applyTreeQuality(mesh);
  }

  unregisterTreeBatch(mesh) {
    this.treeSystem?.unregister(mesh);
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
    this.treeSystem?.setQuality(density, castShadows);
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
            // Forests: young, lower trees along the edge (okrajek) and grassy glades inside.
            let edgeScale = 1;
            if (area.kind === "forest" && this.isInTile(px, pz)) {
              const edge = distanceToRing(px, pz, polygon);
              if (edge > 25 && isForestClearing(px, pz)) {
                column++;
                continue;
              }
              edgeScale = 0.55 + 0.45 * smoothstep(0, 15, edge);
            }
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
                  : (0.82 + deterministicUnit(seed + 47) * 0.72) * edgeScale,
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
    // Lone trees on field margins (miedze): every ~35 m along a field's edge, now and then.
    (areas ?? []).filter((area) => area.kind === "farmland" && area.points.length >= 4).forEach((area, areaIndex) => {
      const { points: outline, minX, maxX, minZ, maxZ } = this.localFeature(area);
      if (!this.boxTouchesTile(minX, maxX, minZ, maxZ, 2)) return;
      let signedArea = 0;
      for (let i = 0; i < outline.length; i++) {
        const a = outline[i];
        const b = outline[(i + 1) % outline.length];
        signedArea += a.x * b.z - b.x * a.z;
      }
      const inward = signedArea < 0 ? 1 : -1;
      for (let i = 0; i < outline.length; i++) {
        const a = outline[i];
        const b = outline[(i + 1) % outline.length];
        const length = Math.hypot(b.x - a.x, b.z - a.z);
        if (length < 20) continue;
        const d = { x: (b.x - a.x) / length, z: (b.z - a.z) / length };
        for (let along = 17; along < length - 5; along += 35) {
          const seed = 7000000 + areaIndex * 10007 + i * 131 + Math.round(along);
          if (deterministicUnit(seed) > 0.12) continue;
          const x = a.x + d.x * along + d.z * inward * 1.1;
          const z = a.z + d.z * along - d.x * inward * 1.1;
          if (!this.isInTile(x, z) || !isClear(x, z)) continue;
          generated.push({
            x,
            z,
            scale: 0.6 + deterministicUnit(seed + 47) * 0.4,
            leafType: deterministicUnit(seed + 31) > 0.85 ? "needleleaved" : "broadleaved",
            seed,
          });
          addToGrid(existingGrid, keyFor(x, z), { x, z });
        }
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

  /**
   * Merges geometries grouped by `${chunk}|${color}` into one mesh per group. `textureOf(color)`
   * names a PBR set for the group, `shaderOf(color)` a material shader (materialShaders.js).
   */
  addMergedMeshes(groups, materialOptions = {}, { castShadow = false, groundOrder = null, textureOf = null, shaderOf = null } = {}) {
    for (const [key, parts] of groups) {
      if (!parts.length) continue;
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      if (!geometry) continue;
      const color = Number(key.split("|").at(-1));
      const texture = textureOf?.(color);
      const material = new THREE.MeshStandardMaterial({
        color,
        roughness: 1,
        side: THREE.DoubleSide,
        ...(texture ? this.textureSet(texture) : {}),
        ...materialOptions,
      });
      const shader = shaderOf?.(color);
      if (shader) material.userData.shader = shader;
      const mesh = new THREE.Mesh(geometry, material);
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

    // Waterways stay flat ribbons just above the terrain, drawn by the water shader with the
    // ripples drifting downstream (OSM waterways point in their flow direction).
    const flat = new Map();
    const rivers = new Map();
    for (const waterway of waterways) {
      const points = this.toLocalPolyline(waterway.points);
      const geometry = this.makeRoadStrip(points, waterway.width, 0.09);
      if (geometry) {
        // uv: metres along the flow, 0 → 1 across.
        const uv = geometry.attributes.uv;
        for (let index = 0; index < uv.count; index++) uv.setXY(index, uv.getX(index) * 5, index % 2);
      }
      pushGrouped(rivers, points, 0x528aa7, geometry);
    }
    for (const parts of rivers.values()) {
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      if (!geometry) continue;
      const mesh = new THREE.Mesh(geometry, makeWaterMaterial(new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }), true));
      mesh.receiveShadow = true;
      makeGroundLayer(mesh, GROUND_ORDER.water);
      this.scene.add(mesh);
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
      // Guard rails are swept steel beams on posts (addGuardRails).
      if (barrier.type === "guard_rail") continue;
      if (barrier.type === "hedge") hedges.push({ points, height, width: barrier.width ?? style.width });
      else if (barrier.type === "fence" || !barrierStyles[barrier.type]) fences.push({ points, height });
      else pushGrouped(raised, points, style.color, this.makeRoadStrip(points, style.width, height, height, 0));
    }
    this.addHedges(hedges);
    this.addFences(fences);

    const railGround = (color) => color === 0x7b756a || color === 0x5d5347;
    this.addMergedMeshes(flat, {}, {
      groundOrder: (color) => color === 0x7b756a
        ? GROUND_ORDER.railBed
        : color === 0x5d5347 ? GROUND_ORDER.railBallast : GROUND_ORDER.water,
      // Track bed and ballast: grit (paved shader: no micro-relief under the track).
      textureOf: (color) => railGround(color) ? "gravel" : null,
      shaderOf: (color) => railGround(color) ? "wet" : null,
    });
    // Walls and kerb-like barriers: concrete and stone grain; steel rails stay plain.
    this.addMergedMeshes(raised, { roughness: 0.9 }, { castShadow: true, shaderOf: (color) => color === 0x8b8e8f ? null : "concrete" });
    this.addPowerLines(powerLines);
  }

  /**
   * Bridges as structures, at the absolute height of their deck (bridgeDecks): a concrete
   * slab under the deck (deeper for viaducts of major roads) whose edge shows wherever the
   * ground falls away, a cornice along both edges carrying a steel railing (road and foot
   * bridges) or steel plate girders (railway bridges), guard rails along the carriageway of
   * major roads, abutment walls where the open span begins and, under long spans, piers with
   * a cap beam, set clear of the roads, railways and water beneath. The deck and its edges
   * get a collider.
   */
  addBridges(ways, railways) {
    const concrete = [];
    const steel = [];
    const guardRail = [];
    // Colliders: deck surfaces (the car rides on surfaceHeight; kept for other bodies) and
    // walls (railings), which the car does collide with.
    const collider = [];
    const walls = [];
    // Depth of the deck top, drawn before the painted ground layers: the paint on the deck
    // stays visible above it, while from above it hides what lies under the deck (the slab
    // underside, a road beneath) and from below the paint on the deck.
    const deckDepth = [];
    const groundAt = (x, z) => this.heightAt(x, z);
    const groundRoads = this.levelNetworks?.get(0) ?? null;
    const quad = (target, a, b, c, d) => target.push(...a, ...b, ...c, ...a, ...c, ...d);
    // Vertical box bar along consecutive samples: `bottom`/`top` relative to each deck height.
    const bar = (target, samples, offset, width, bottom, top, skip = null) => {
      for (let index = 1; index < samples.length; index++) {
        const [a, b] = [samples[index - 1], samples[index]];
        if (skip?.(a, b)) continue;
        const at = (s, side, y) => [s.x + s.nx * (offset + side * width / 2), s.deck + y, s.z + s.nz * (offset + side * width / 2)];
        quad(target, at(a, -1, bottom), at(b, -1, bottom), at(b, -1, top), at(a, -1, top));
        quad(target, at(a, 1, bottom), at(b, 1, bottom), at(b, 1, top), at(a, 1, top));
        quad(target, at(a, -1, top), at(b, -1, top), at(b, 1, top), at(a, 1, top));
        quad(target, at(a, -1, bottom), at(b, -1, bottom), at(b, 1, bottom), at(a, 1, bottom));
      }
    };
    const box = (target, centre, along, sizeAlong, sizeAcross, bottom, top) => {
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => [
        centre.x + along.x * u * sizeAlong / 2 - along.z * v * sizeAcross / 2,
        centre.z + along.z * u * sizeAlong / 2 + along.x * v * sizeAcross / 2,
      ]);
      for (let k = 0; k < 4; k++) {
        const [p, q] = [corners[k], corners[(k + 1) % 4]];
        quad(target, [p[0], bottom, p[1]], [q[0], bottom, q[1]], [q[0], top, q[1]], [p[0], top, p[1]]);
      }
      quad(target, ...corners.map(([x, z]) => [x, top, z]));
    };
    const sampled = (points, deckAt) => {
      const line = resamplePolyline(points, 1.5);
      return line.map((point, index) => {
        const previous = line[Math.max(0, index - 1)];
        const next = line[Math.min(line.length - 1, index + 1)];
        const direction = normalize2(next.x - previous.x, next.z - previous.z);
        return { x: point.x, z: point.z, dx: direction.x, dz: direction.z, nx: direction.z, nz: -direction.x, deck: deckAt(point.x, point.z) };
      });
    };
    for (const [list, isRail] of [[ways, false], [railways, true]]) {
      for (const way of list) {
        if (!way.bridge || way.tunnel || way.points.length < 2) continue;
        const level = wayLevel(way);
        const deckAt = (x, z) => this.terrain.bridgeHeightAt(x, z, level) ?? groundAt(x, z);
        const samples = sampled(way.points.map((point) => this.geoToLocal(point.lon, point.lat)), deckAt);
        if (samples.length < 2) continue;
        const halfWidth = bridgeHalfWidth(way, isRail);
        const outer = halfWidth + BRIDGE.cornice;
        const top = BRIDGE.corniceHeight;
        const slab = bridgeSlab(way, isRail);
        // Where another carriageway of this level merges (a slip road joining a viaduct), the
        // edge of this deck lies on that carriageway: no cornice, railing or wall there.
        const network = isRail ? null : this.levelNetworks?.get(level);
        const merged = (s, offset) => !!network && network.distance(s.x + s.nx * offset, s.z + s.nz * offset) < -0.3;
        const mergedSide = (side) => (a, b) => merged(a, side * (halfWidth + BRIDGE.cornice)) || merged(b, side * (halfWidth + BRIDGE.cornice));
        // Slab edge and underside reach down to the slab depth, never below the ground.
        const under = (s, offset) => Math.min(s.deck + top, Math.max(s.deck - slab, groundAt(s.x + s.nx * offset, s.z + s.nz * offset)));
        // Transition plates: where the deck ends on the ground, its collider runs on 3 m and
        // eases into the ground heightfield, which (sampled every 2–8 m) never quite meets the
        // deck edge: no step for the wheels.
        for (const [end, inward] of [[samples[0], 1], [samples.at(-1), -1]]) {
          if (Math.abs(end.deck - groundAt(end.x, end.z)) > 0.6) continue;
          const far = { ...end, x: end.x - end.dx * inward * 3, z: end.z - end.dz * inward * 3 };
          const farY = groundAt(far.x, far.z) - 0.05;
          const corner = (s, offset, y) => [s.x + s.nx * offset, y, s.z + s.nz * offset];
          quad(collider, corner(end, -outer, end.deck), corner(far, -outer, farY), corner(far, outer, farY), corner(end, outer, end.deck));
        }
        for (let index = 1; index < samples.length; index++) {
          const [a, b] = [samples[index - 1], samples[index]];
          const at = (s, offset, y) => [s.x + s.nx * offset, y, s.z + s.nz * offset];
          for (const side of [-1, 1]) {
            const inner = side * (halfWidth - 0.05);
            const edge = side * outer;
            const open = mergedSide(side)(a, b);
            if (!open) {
              quad(concrete, at(a, inner, a.deck + ROAD_SURFACE_Y - 0.03), at(b, inner, b.deck + ROAD_SURFACE_Y - 0.03), at(b, inner, b.deck + top), at(a, inner, a.deck + top));
              quad(concrete, at(a, inner, a.deck + top), at(b, inner, b.deck + top), at(b, edge, b.deck + top), at(a, edge, a.deck + top));
              quad(concrete, at(a, edge, a.deck + top), at(b, edge, b.deck + top), at(b, edge, under(b, edge)), at(a, edge, under(a, edge)));
            }
            // Collider: deck to the railing, and the railing as a wall.
            // At the deck height itself, like the ground heightfield under the roads it continues.
            quad(collider, at(a, 0, a.deck), at(b, 0, b.deck), at(b, edge, b.deck), at(a, edge, a.deck));
            const paved = side * Math.max(0.5, halfWidth - 0.15);
            quad(deckDepth, at(a, 0, a.deck), at(b, 0, b.deck), at(b, paved, b.deck), at(a, paved, a.deck));
            if (!open) quad(walls, at(a, edge, a.deck), at(b, edge, b.deck), at(b, edge, b.deck + top + BRIDGE.railing), at(a, edge, a.deck + top + BRIDGE.railing));
          }
          // Underside, where the ground has fallen away below the slab.
          if (Math.max(a.deck - groundAt(a.x, a.z), b.deck - groundAt(b.x, b.z)) > slab) {
            for (const [from, to] of [[-outer, 0], [0, outer]]) {
              quad(concrete, at(a, from, under(a, from)), at(b, from, under(b, from)), at(b, to, under(b, to)), at(a, to, under(a, to)));
            }
          }
        }
        for (const side of [-1, 1]) {
          const offset = side * (halfWidth + BRIDGE.cornice / 2);
          if (isRail) {
            // Plate girders (blachownice) along both sides.
            bar(steel, samples, side * (halfWidth + 0.2), 0.2, -slab + 0.1, top + 1.0);
            continue;
          }
          const skip = mergedSide(side);
          // The guard rail stands inside the edge: it stops a little earlier at a merge.
          const skipRail = (a, b) => skip(a, b) || merged(a, side * (halfWidth + 3)) || merged(b, side * (halfWidth + 3));
          if (MAJOR_BRIDGE_ROADS.has(way.type)) {
            // Guard rail (bariera) along the carriageway edge, on posts every 2 m.
            const rail = side * (halfWidth - 0.35);
            bar(guardRail, samples, rail, 0.1, ROAD_SURFACE_Y + 0.45, ROAD_SURFACE_Y + 0.78, skipRail);
            samples.forEach((s, index) => {
              if (index % 2 === 0 && !skipRail(s, s)) box(guardRail, { x: s.x + s.nx * (rail - side * 0.12), z: s.z + s.nz * (rail - side * 0.12) }, { x: s.dx, z: s.dz }, 0.1, 0.12, s.deck + ROAD_SURFACE_Y, s.deck + ROAD_SURFACE_Y + 0.75);
            });
          }
          bar(steel, samples, offset, 0.07, top + BRIDGE.railing - 0.06, top + BRIDGE.railing, skip);
          bar(steel, samples, offset, 0.05, top + 0.45, top + 0.5, skip);
          let travelled = BRIDGE.postSpacing;
          for (let index = 0; index < samples.length; index++) {
            if (index > 0) travelled += Math.hypot(samples[index].x - samples[index - 1].x, samples[index].z - samples[index - 1].z);
            if (travelled < BRIDGE.postSpacing && index < samples.length - 1) continue;
            travelled = 0;
            const s = samples[index];
            if (skip(s, s)) continue;
            box(steel, { x: s.x + s.nx * offset, z: s.z + s.nz * offset }, { x: s.dx, z: s.dz }, 0.08, 0.08, s.deck + top, s.deck + top + BRIDGE.railing);
          }
        }
        // Abutments (przyczółki): a wall across the bridge where the open span begins, on
        // both banks. Found along the whole way so that tiles agree.
        const feature = (isRail ? this.mapRailways : this.mapWays).find((candidate) => candidate.points.includes(way.points[0])) ?? way;
        const whole = sampled(this.localFeature(feature).points, deckAt);
        const open = whole.map((s) => s.deck - groundAt(s.x, s.z) > slab + 0.15);
        const first = open.indexOf(true);
        const last = open.lastIndexOf(true);
        if (first < 0) continue;
        const lowestAcross = (centre, s) => {
          let low = Infinity;
          for (let offset = -outer; offset <= outer + 0.01; offset += outer / 2) low = Math.min(low, groundAt(centre.x + s.nx * offset, centre.z + s.nz * offset));
          return low;
        };
        for (const index of new Set([first, last])) {
          const s = whole[index];
          if (!this.isInTile(s.x, s.z)) continue;
          const sign = index === first ? -1 : 1;
          const centre = { x: s.x + s.dx * sign * 0.25, z: s.z + s.dz * sign * 0.25 };
          box(concrete, centre, { x: s.dx, z: s.dz }, 0.5, outer * 2, lowestAcross(centre, s) - 0.3, s.deck - slab + 0.05);
        }
        // Piers under spans longer than ~32 m, each moved (up to 9 m) off whatever is beneath.
        const span = (last - first) * 1.5;
        const bays = Math.ceil(span / 32);
        const clearOfWays = (s) => {
          for (let offset = -outer; offset <= outer + 0.01; offset += 1.5) {
            const x = s.x + s.nx * offset;
            const z = s.z + s.nz * offset;
            if (groundRoads && groundRoads !== this.roadNetwork && groundRoads.distance(x, z) < 1.2) return false;
            if (this.isWaterAt(x, z, 1) || this.nearLine(x, z, this.mapRailways, 3.5)) return false;
          }
          return true;
        };
        for (let bay = 1; bay < bays; bay++) {
          const target = first + Math.round(((last - first) * bay) / bays);
          let s = null;
          for (const shift of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]) {
            const candidate = whole[target + shift];
            if (candidate && open[target + shift] && clearOfWays(candidate)) {
              s = candidate;
              break;
            }
          }
          if (!s || !this.isInTile(s.x, s.z)) continue;
          const low = lowestAcross(s, s) - 0.3;
          const capTop = s.deck - slab + 0.05;
          const capBottom = capTop - (halfWidth > 3 ? 1 : 0.6);
          if (capBottom - low < 1) continue;
          box(concrete, s, { x: s.dx, z: s.dz }, halfWidth > 3 ? 1.4 : 0.8, outer * 2 - 0.4, capBottom, capTop);
          const columns = halfWidth > 3 ? Math.max(2, Math.round((halfWidth * 2) / 6)) : 1;
          const radius = halfWidth > 3 ? 0.55 : 0.3;
          for (let column = 0; column < columns; column++) {
            const offset = columns === 1 ? 0 : (((column + 0.5) / columns) * 2 - 1) * (halfWidth - 0.8);
            const pillar = new THREE.CylinderGeometry(radius, radius, capBottom - low, 16, 1, true)
              .translate(s.x + s.nx * offset, (capBottom + low) / 2, s.z + s.nz * offset)
              .toNonIndexed();
            concrete.push(...pillar.attributes.position.array);
            pillar.dispose();
          }
        }
      }
    }
    const meshOf = (positions, material, name) => {
      if (!positions.length) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = name;
      this.scene.add(mesh);
    };
    meshOf(concrete, concreteMaterial({ color: 0xb4b0a6, roughness: 0.95, side: THREE.DoubleSide }), "bridges");
    meshOf(steel, new THREE.MeshStandardMaterial({ color: 0x59636a, roughness: 0.55, metalness: 0.5, side: THREE.DoubleSide }), "bridgeRailings");
    meshOf(guardRail, new THREE.MeshStandardMaterial({ color: 0xb4b9ba, roughness: 0.38, metalness: 0.65, side: THREE.DoubleSide }), "bridgeGuardRails");
    if (deckDepth.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(deckDepth, 3));
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide }));
      mesh.renderOrder = GROUND_ORDER.ground - 2;
      mesh.name = "bridgeDeckDepth";
      this.scene.add(mesh);
    }
    if (collider.length) {
      this.physics?.addTrimesh?.(
        new Float32Array(collider),
        Uint32Array.from({ length: collider.length / 3 }, (_, index) => index),
        { friction: 0, restitution: 0, ground: true }
      );
    }
    if (walls.length) {
      this.physics?.addTrimesh?.(
        new Float32Array(walls),
        Uint32Array.from({ length: walls.length / 3 }, (_, index) => index),
        { friction: 0.1, restitution: 0 }
      );
    }
  }

  /** Whether (x, z) lies within `distance` of any of the line `features`. */
  nearLine(x, z, features, distance) {
    const limit = distance * distance;
    for (const feature of features ?? []) {
      const box = this.localFeature(feature);
      if (x < box.minX - distance || x > box.maxX + distance || z < box.minZ - distance || z > box.maxZ + distance) continue;
      for (let index = 1; index < box.points.length; index++) {
        if (distanceToSegmentSquared(x, z, box.points[index - 1], box.points[index]) < limit) return true;
      }
    }
    return false;
  }

  /** Unit direction of `way` at its segment nearest to (x, z). */
  wayDirectionAt(way, x, z) {
    const points = this.localFeature(way).points;
    let best = null;
    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1];
      const b = points[index];
      const distance = distanceToSegmentSquared(x, z, a, b);
      if (!best || distance < best.distance) best = { distance, a, b };
    }
    if (!best) return null;
    return normalize2(best.b.x - best.a.x, best.b.z - best.a.z);
  }

  /**
   * Steel W-beam guard rails (bariery energochłonne): along the median of every dual
   * carriageway and wherever OSM maps `barrier=guard_rail`. Beams sit on posts every 2 m
   * and are ramped down to the ground over the last 4 m of a run. Runs are computed from
   * the whole road, so neighbouring tiles continue them seamlessly.
   */
  /**
   * Shallow ditches beside country roads without kerbs: a dark, damp strip fading into the
   * verge. Where another road or a driveway crosses, the ditch stops; short gaps get concrete
   * culvert heads (przepusty) at both ends.
   */
  addRoadsideDitches(surface) {
    const network = this.roadNetwork;
    if (!network) return;
    const outward = (point) => {
      const e = 0.05;
      return normalize2(
        network.distance(point.x + e, point.z) - network.distance(point.x - e, point.z),
        network.distance(point.x, point.z + e) - network.distance(point.x, point.z - e)
      );
    };
    const strips = [];
    const culverts = [];
    for (const edge of surface.edges) {
      const points = resamplePolyline(edge.points, 2);
      if (points.length < 2) continue;
      const samples = points.map((point) => {
        const normal = outward(point);
        const centre = { x: point.x + normal.x * DITCH.centre, z: point.z + normal.z * DITCH.centre };
        const way = point.way;
        // A junction, driveway or other road where the ditch has to pass under (culvert).
        const cut = !way || !COUNTRY_ROAD_TYPES.has(way.type) || network.inJunction(point.x, point.z, way) ||
          network.distance(centre.x, centre.z) < DITCH.centre - 0.4;
        const ok = !cut && !this.hasKerb(way, centre) &&
          this.isInsideContextArea(centre, DITCH_AREA_KINDS) &&
          network.distance(point.x + normal.x * DITCH.outer, point.z + normal.z * DITCH.outer) > DITCH.outer - 0.6 &&
          !this.pointNearBuilding(centre.x, centre.z, 2);
        return { point, normal, centre, ok, cut };
      });
      // Runs of ditch; a run ending at a cut (junction, driveway) gets a culvert head there.
      let run = null;
      for (let index = 0; index < samples.length; index++) {
        const sample = samples[index];
        if (sample.ok) {
          run ??= { samples: [], headStart: Boolean(samples[index - 1]?.cut), headEnd: false };
          run.samples.push(sample);
          continue;
        }
        if (run) {
          run.headEnd = sample.cut;
          if (run.samples.length >= 3) strips.push(run);
        }
        run = null;
      }
      if (run && run.samples.length >= 3) strips.push(run);
    }
    // Cross-section (offset from the road edge, depth): grassy banks and a 0.9 m flat bottom.
    const profile = [[DITCH.inner, 0], [1.45, -DITCH.depth], [2.35, -DITCH.depth], [DITCH.outer, 0]];
    // Ends rise to the ground over two samples, so a run never ends in an open cut.
    const depthScale = (run, index) => Math.min(1, index / 2, (run.samples.length - 1 - index) / 2);
    for (const run of strips) {
      const along = (sample, sign) => ({ x: sample.normal.z * sign, z: -sample.normal.x * sign });
      const n = run.samples.length;
      if (run.headStart) culverts.push({ sample: run.samples[1], depth: depthScale(run, 1), along: along(run.samples[1], -1) });
      if (run.headEnd) culverts.push({ sample: run.samples[n - 2], depth: depthScale(run, n - 2), along: along(run.samples[n - 2], 1) });
    }
    // Ditches of two roads meeting at a corner end at one shared pipe.
    for (let index = culverts.length - 1; index >= 0; index--) {
      const { centre } = culverts[index].sample;
      if (culverts.some((other, k) => k < index && Math.hypot(other.sample.centre.x - centre.x, other.sample.centre.z - centre.z) < 5)) {
        culverts.splice(index, 1);
      }
    }
    if (strips.length) {
      const positions = [];
      const colors = [];
      const uvs = [];
      const mask = [];
      const at = (sample, offset, y) => [sample.point.x + sample.normal.x * offset, y, sample.point.z + sample.normal.z * offset];
      // Damp, darker soil and grass towards the bottom.
      const shade = (depth) => 1 - 0.22 * Math.min(1, -depth / DITCH.depth);
      for (const run of strips) {
        for (let index = 1; index < run.samples.length; index++) {
          const a = run.samples[index - 1];
          const b = run.samples[index];
          const scaleA = depthScale(run, index - 1);
          const scaleB = depthScale(run, index);
          for (let k = 0; k < profile.length - 1; k++) {
            const corners = [
              [a, k, scaleA], [b, k, scaleB], [b, k + 1, scaleB],
              [a, k, scaleA], [b, k + 1, scaleB], [a, k + 1, scaleA],
            ];
            for (const [sample, row, scale] of corners) {
              const [offset, depth] = profile[row];
              const point = at(sample, offset, depth * scale);
              positions.push(...point);
              uvs.push(point[0], point[2]);
              const value = shade(depth * scale);
              colors.push(value, value * 1.02, value * 0.95);
            }
          }
          // Depth-only ground beside the ditch (over the road edge and the far verge), so its
          // near bank hides the bottom although the painted ground itself writes no depth.
          for (const [from, to, yFrom, yTo] of [[-2.5, DITCH.inner, ROAD_SURFACE_Y, 0], [DITCH.outer, DITCH.outer + 1.8, 0, 0]]) {
            mask.push(...at(a, from, yFrom), ...at(b, from, yFrom), ...at(b, to, yTo));
            mask.push(...at(a, from, yFrom), ...at(b, to, yTo), ...at(a, to, yTo));
          }
        }
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
      geometry.computeVertexNormals();
      const material = new THREE.MeshStandardMaterial({
        color: LAWN_TINTS.ground,
        ...this.textureSet("lawn"),
        vertexColors: true,
        roughness: 1,
        side: THREE.DoubleSide,
      });
      material.userData.shader = "ground";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      // After the painted ground layers, before everything standing on the ground.
      mesh.renderOrder = GROUND_ORDER.marking + 51;
      mesh.userData.drape = "terrain";
      mesh.name = "ditches";
      const maskGeometry = new THREE.BufferGeometry();
      maskGeometry.setAttribute("position", new THREE.Float32BufferAttribute(mask, 3));
      const maskMesh = new THREE.Mesh(maskGeometry, new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide }));
      maskMesh.renderOrder = GROUND_ORDER.marking + 50;
      maskMesh.userData.drape = "terrain";
      maskMesh.name = "ditchMask";
      this.scene.add(maskMesh, mesh);
    }
    const heads = culverts.filter(({ sample }) => this.isInTile(sample.centre.x, sample.centre.z));
    if (heads.length) {
      // Concrete ring of a culvert pipe (0.6 m bore) set into the ditch, axis along the ditch.
      const ring = new THREE.CylinderGeometry(0.42, 0.42, 0.25, 14, 1, true);
      const inner = new THREE.CylinderGeometry(0.32, 0.32, 0.25, 14, 1, true);
      inner.scale(-1, 1, 1);
      const lip = new THREE.RingGeometry(0.32, 0.42, 14).rotateX(-Math.PI / 2).translate(0, 0.125, 0);
      const geometry = mergeGeometries([ring, inner, lip], false);
      geometry.rotateX(Math.PI / 2);
      geometry.translate(0, 0.12, 0);
      const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshStandardMaterial({ color: 0x9d9a92, roughness: 0.92, side: THREE.DoubleSide }), heads.length);
      const dummy = new THREE.Object3D();
      heads.forEach(({ sample, depth, along }, index) => {
        // Pipe axis along the ditch, its bottom in the ditch bottom.
        dummy.position.set(sample.centre.x, -DITCH.depth * depth + 0.3 - 0.12, sample.centre.z);
        dummy.rotation.set(0, Math.atan2(along.x, along.z), 0);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = "culverts";
      this.scene.add(mesh);
    }
  }

  /**
   * White guide posts (U-1a) every 50 m along both sides of country roads outside built-up
   * areas: a black band near the top and a reflector facing the traffic (red on the right,
   * white on the left). Spaced along each way from its start, so tiles agree on positions.
   */
  addGuidePosts(rect) {
    const network = this.roadNetwork;
    if (!network) return;
    const posts = { right: [], left: [] };
    for (const way of this.featuresNear(this.mapWays ?? [], rect, 4)) {
      if (!COUNTRY_ROAD_TYPES.has(way.type) || way.type === "residential") continue;
      if (UNPAVED_SURFACES.has(String(way.surface ?? "").toLowerCase())) continue;
      const points = this.localFeature(way).points;
      let travelled = 0;
      let next = WORLD.guidePostSpacing / 2;
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1];
        const b = points[index];
        const length = Math.hypot(b.x - a.x, b.z - a.z);
        while (next <= travelled + length) {
          const t = (next - travelled) / length;
          next += WORLD.guidePostSpacing;
          const dir = normalize2(b.x - a.x, b.z - a.z);
          const x = a.x + (b.x - a.x) * t;
          const z = a.z + (b.z - a.z) * t;
          const offset = (way.width ?? 6) / 2 + 0.75;
          for (const side of [1, -1]) {
            // Right of the drawing direction is (-dz, dx) in the local frame.
            const px = x - dir.z * offset * side;
            const pz = z + dir.x * offset * side;
            if (!this.isInTile(px, pz)) continue;
            const clearance = network.distance(px, pz);
            if (clearance < 0.45 || clearance > 1.4) continue;
            if (!this.isInsideContextArea({ x: px, z: pz }, DITCH_AREA_KINDS)) continue;
            if (this.pointNearBuilding(px, pz, 3)) continue;
            // Reflector faces the traffic driving on this side (right-hand traffic).
            const facing = side === 1 ? { x: -dir.x, z: -dir.z } : { x: dir.x, z: dir.z };
            posts[side === 1 ? "right" : "left"].push({ x: px, z: pz, angle: Math.atan2(facing.x, facing.z) });
            if (way.oneway) break;
          }
        }
        travelled += length;
      }
    }
    for (const [side, list] of Object.entries(posts)) {
      if (!list.length) continue;
      const mesh = new THREE.InstancedMesh(guidePostGeometry(side === "right"), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5 }), list.length);
      const dummy = new THREE.Object3D();
      list.forEach(({ x, z, angle }, index) => {
        dummy.position.set(x, 0, z);
        dummy.rotation.set(0, angle, 0);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = true;
      mesh.name = "guidePosts";
      this.scene.add(mesh);
    }
  }

  addGuardRails(rect) {
    if (!this.roadNetwork) return;
    const ways = this.featuresNear(this.mapWays ?? [], rect, 30)
      .filter((way) => isDualCarriagewayCandidate(way) && !way.bridge && !way.tunnel)
      .map((way) => ({ way, points: this.localFeature(way).points }));
    const runs = findMedianRails(this.roadNetwork, ways, (way, x, z) => this.wayDirectionAt(way, x, z));
    for (const barrier of this.featuresNear(this.mapBarriers ?? [], rect, 1)) {
      if (barrier.type !== "guard_rail") continue;
      const points = this.localFeature(barrier).points;
      const lengths = [0];
      for (let index = 1; index < points.length; index++) {
        lengths.push(lengths[index - 1] + Math.hypot(points[index].x - points[index - 1].x, points[index].z - points[index - 1].z));
      }
      runs.push({ points, lengths });
    }
    if (!runs.length) return;

    const positions = [];
    const posts = [];
    const beam = [[0.1, 0.44], [0.155, 0.5], [0.12, 0.595], [0.155, 0.69], [0.1, 0.75]];
    for (const run of runs) {
      const { points, lengths } = run;
      const total = lengths.at(-1);
      if (total < 4) continue;
      const ramp = (index) => Math.max(0, Math.min(1, lengths[index] / 4, (total - lengths[index]) / 4));
      const side = points.map((point, index) => {
        const previous = points[Math.max(0, index - 1)];
        const next = points[Math.min(points.length - 1, index + 1)];
        const dir = normalize2(next.x - previous.x, next.z - previous.z);
        return { x: -dir.z, z: dir.x };
      });
      const profile = (index, sign) => beam.map(([offset, y]) => [
        points[index].x + side[index].x * offset * sign,
        y * ramp(index),
        points[index].z + side[index].z * offset * sign,
      ]);
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1];
        const b = points[index];
        if (!this.isInTile((a.x + b.x) / 2, (a.z + b.z) / 2)) continue;
        for (const sign of [1, -1]) {
          const from = profile(index - 1, sign);
          const to = profile(index, sign);
          for (let k = 0; k < beam.length - 1; k++) {
            positions.push(...from[k], ...to[k], ...to[k + 1], ...from[k], ...to[k + 1], ...from[k + 1]);
          }
        }
      }
      points.forEach((point, index) => {
        const height = 0.75 * ramp(index);
        if (height > 0.25 && this.isInTile(point.x, point.z)) {
          posts.push({ x: point.x, z: point.z, height: height + 0.05, angle: Math.atan2(side[index].x, side[index].z) });
        }
      });
    }
    const material = new THREE.MeshStandardMaterial({ color: 0xb4b9ba, roughness: 0.38, metalness: 0.65, side: THREE.DoubleSide });
    if (positions.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
    if (posts.length) {
      const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.12, 1, 0.1).translate(0, 0.5, 0), material, posts.length);
      const dummy = new THREE.Object3D();
      posts.forEach(({ x, z, height, angle }, index) => {
        dummy.position.set(x, 0, z);
        dummy.rotation.set(0, angle, 0);
        dummy.scale.set(1, height, 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = true;
      this.scene.add(mesh);
    }
  }

  /** Whether detached houses at (x, z) get fenced gardens (by the land use there). */
  isPlotArea(x, z) {
    for (const area of this.featuresNear(this.mapAreas ?? [], { minX: x, maxX: x, minZ: z, maxZ: z })) {
      if (!NO_PLOT_AREA_KINDS.has(area.kind)) continue;
      if (pointInPolygon(x, z, this.localFeature(area).points)) return false;
    }
    return true;
  }

  /**
   * Garden fences of detached houses: each house gets a plot bounded by its neighbours
   * (halfway between the buildings) and by the street (a little behind the kerb). Street
   * sides get a front fence with a driveway gate — wooden pickets or a steel bar panel on a
   * low concrete plinth with posts — the other sides a chain-link fence. Fences open where
   * driveways, paths, buildings or mapped barriers are in the way.
   */
  addPlotFences(rect) {
    if (!this.roadNetwork || !this.mapBuildings?.length) return;
    const footprints = this.mapBuildings
      .filter((building) => building.points?.length >= 4)
      .map((building) => ({ points: this.localFeature(building).points, building }));
    const { houses, fences } = buildPlots(footprints, {
      isPlotArea: (x, z) => this.isPlotArea(x, z),
      roadsNear: (x, z, radius) => [...this.getNearbyDriveableRoadSegments(x, z)]
        .filter((segment) => !(segment.type === "service" && segment.width <= 3.6) &&
          distanceToSegmentSquared(x, z, { x: segment.a.x, z: segment.a.y }, { x: segment.b.x, z: segment.b.y }) < radius * radius)
        .map((segment) => ({ a: { x: segment.a.x, z: segment.a.y }, b: { x: segment.b.x, z: segment.b.y }, width: segment.width })),
    });
    this.tilePlotHouses = houses;
    if (!fences.length) return;

    // Obstacles a fence opens for.
    const cell = 16;
    const footprintGrid = new Map();
    for (const { points } of footprints) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const point of points) {
        minX = Math.min(minX, point.x);
        maxX = Math.max(maxX, point.x);
        minZ = Math.min(minZ, point.z);
        maxZ = Math.max(maxZ, point.z);
      }
      const entry = { points, minX: minX - 0.3, maxX: maxX + 0.3, minZ: minZ - 0.3, maxZ: maxZ + 0.3 };
      for (let x = Math.floor(entry.minX / cell); x <= Math.floor(entry.maxX / cell); x++) {
        for (let z = Math.floor(entry.minZ / cell); z <= Math.floor(entry.maxZ / cell); z++) {
          const key = `${x}:${z}`;
          if (!footprintGrid.has(key)) footprintGrid.set(key, []);
          footprintGrid.get(key).push(entry);
        }
      }
    }
    const barrierSegments = [];
    for (const barrier of this.featuresNear(this.mapBarriers ?? [], rect, 40)) {
      const points = this.localFeature(barrier).points;
      for (let index = 1; index < points.length; index++) barrierSegments.push([points[index - 1], points[index]]);
    }
    const blocked = (x, z) => {
      if (this.roadNetwork.distance(x, z) < 0.6) return true;
      for (const entry of footprintGrid.get(`${Math.floor(x / cell)}:${Math.floor(z / cell)}`) ?? []) {
        if (x < entry.minX || x > entry.maxX || z < entry.minZ || z > entry.maxZ) continue;
        if (pointInPolygon(x, z, entry.points)) return true;
        for (let index = 0; index < entry.points.length; index++) {
          if (distanceToSegmentSquared(x, z, entry.points[index], entry.points[(index + 1) % entry.points.length]) < 0.09) return true;
        }
      }
      for (const segment of this.getNearbyWalkableWaySegments(x, z)) {
        const radius = (segment.width ?? 1.8) / 2 + 0.3;
        if (distanceToSegmentSquared(x, z, { x: segment.a.x, z: segment.a.y }, { x: segment.b.x, z: segment.b.y }) < radius * radius) return true;
      }
      for (const [a, b] of barrierSegments) {
        if (distanceToSegmentSquared(x, z, a, b) < 0.49) return true;
      }
      return this.isInsideContextArea({ x, z }, NO_FENCE_AREA_KINDS);
    };

    const fronts = new Map();
    const sides = [];
    const step = 0.25;
    for (const fence of fences) {
      const inTile = clipSegmentToRect(fence.a, fence.b, rect);
      if (!inTile) continue;
      const length = Math.hypot(fence.b.x - fence.a.x, fence.b.z - fence.a.z);
      const gate = fence.front ? gateInterval(fence, fence.house.points) : null;
      // Free stretches along the whole fence (sampled from its start, the same in every tile).
      const free = [];
      let start = null;
      const count = Math.max(1, Math.round(length / step));
      for (let k = 0; k <= count; k++) {
        const s = (length * k) / count;
        const x = fence.a.x + ((fence.b.x - fence.a.x) * s) / length;
        const z = fence.a.z + ((fence.b.z - fence.a.z) * s) / length;
        const open = (gate && s > gate[0] && s < gate[1]) || blocked(x, z);
        if (!open && start === null) start = s;
        if ((open || k === count) && start !== null) {
          free.push([start, open ? (length * (k - 1)) / count : s]);
          start = null;
        }
      }
      const style = deterministicUnit(Math.round(fence.house.points?.[0]?.x ?? 0) * 7.13 + Math.round(fence.house.points?.[0]?.z ?? 0) * 3.71);
      const sideStyle = deterministicUnit(style * 931.7 + 0.37);
      const frontPicket = style < 0.55;
      const frontColor = frontPicket
        ? PICKET_COLORS[Math.floor(style * 97) % PICKET_COLORS.length]
        : PANEL_COLORS[Math.floor(style * 89) % PANEL_COLORS.length];
      const frontKey = `${frontPicket ? "fencePicket" : "fencePanel"}|${frontColor}`;
      const frontGroup = () => {
        if (!fronts.has(frontKey)) fronts.set(frontKey, { texture: frontPicket ? "fencePicket" : "fencePanel", color: frontColor, pieces: [] });
        return fronts.get(frontKey);
      };
      // The driveway gate: one closed leaf of the front fence's infill between two stout posts.
      if (gate) {
        const g0 = Math.max(gate[0], inTile[0] * length);
        const g1 = Math.min(gate[1], inTile[1] * length);
        if (g1 - g0 > 0.3) {
          const at = (s) => new THREE.Vector2(
            fence.a.x + ((fence.b.x - fence.a.x) * s) / length,
            fence.a.z + ((fence.b.z - fence.a.z) * s) / length
          );
          frontGroup().pieces.push({
            points: [at(g0), at(g1)],
            postColor: FENCE_POST_COLORS[Math.floor(style * 53) % FENCE_POST_COLORS.length],
            gate: true,
            ends: [g0 === gate[0], g1 === gate[1]],
          });
        }
      }
      for (const [from, to] of free) {
        const s0 = Math.max(from, inTile[0] * length);
        const s1 = Math.min(to, inTile[1] * length);
        if (s1 - s0 < 0.5) continue;
        const at = (s) => new THREE.Vector2(
          fence.a.x + ((fence.b.x - fence.a.x) * s) / length,
          fence.a.z + ((fence.b.z - fence.a.z) * s) / length
        );
        const points = [at(s0), at(s1)];
        if (!fence.front) {
          // Side and back fences: mostly green PVC-coated mesh, often on a concrete board.
          sides.push({
            points,
            height: 1.5,
            color: sideStyle < 0.55 ? FENCE_MESH_COLORS.green : sideStyle < 0.8 ? FENCE_MESH_COLORS.galvanised : FENCE_MESH_COLORS.anthracite,
            plinth: deterministicUnit(sideStyle * 71.3) < 0.65 ? 0.25 : 0,
          });
          continue;
        }
        const postColor = FENCE_POST_COLORS[Math.floor(style * 53) % FENCE_POST_COLORS.length];
        frontGroup().pieces.push({ points, postColor, s0, s1, start: s0 });
      }
    }
    this.addFences(sides);
    this.addFrontFences([...fronts.values()]);
  }

  /**
   * What makes a plot a garden: a mown lawn, a strip of gravel or paving round the house, a
   * landing (with steps where the floor stands above the ground) at the front door and a path
   * from it to the paved driveway, which runs from the gate to beside the house; behind the
   * house (sometimes) vegetable beds, a clothesline and a few small fruit trees. Built for
   * houses whose centre lies in the tile; everything is seeded by the house position. The
   * plot's zones are kept in `tilePlotZones`, so grass grows on the lawn only.
   */
  addGardens() {
    const driveways = [];
    const soil = [];
    const plants = [];
    const lines = [];
    const lawns = [];
    const aprons = { gravel: [], paving: [] };
    const edgings = [];
    const paving = [];
    const steps = [];
    for (const house of this.tilePlotHouses ?? []) {
      if (!house.plot || !this.isInTile(house.cx, house.cz)) continue;
      const plot = house.plot;
      const seed = Math.round(house.cx * 10) * 0.713 + Math.round(house.cz * 10) * 0.371;
      const random = (k) => deterministicUnit(seed + k * 17.31);
      const centre = { x: house.cx, z: house.cz };
      const insidePlot = (x, z, margin) => pointInPolygon(x, z, plot) && distanceToRing(x, z, plot) >= margin;
      const clearOfHouse = (x, z, margin) => !pointInPolygon(x, z, house.points) && distanceToRing(x, z, house.points) >= margin;
      const pavingColor = GARDEN_PAVING_COLORS[Math.floor(random(30) * GARDEN_PAVING_COLORS.length)];

      // Lawn over the whole plot, a little greener or drier from garden to garden.
      lawns.push({ points: plot, tint: 0.92 + random(31) * 0.14, dry: random(32) });
      // Round the house: washed gravel or paving behind a concrete edging, or (older houses)
      // grass up to the wall.
      const apronKind = random(33) < 0.55 ? "gravel" : random(33) < 0.85 ? "paving" : null;
      const zone = {
        plot: plot.map((p) => ({ x: p.x, z: p.z })),
        house: house.points.map((p) => ({ x: p.x, z: p.z })),
        apron: apronKind ? WORLD.apronWidth : 0.15,
        bare: [],
      };
      this.tilePlotZones?.push(zone);
      if (apronKind) {
        const quads = polygonEdgeStrip(house.points, -WORLD.apronWidth);
        aprons[apronKind].push(...quads.map((quad) => ({ quad, color: pavingColor })));
        if (quads.length >= 3) edgings.push(quads.map((quad) => quad[3]));
      }

      // Front door (as addBuildings places it): a landing, and steps down to the ground.
      const building = house.source?.building;
      const door = building && RESIDENTIAL_KINDS.has(building.kind ?? "yes") && (building.height ?? 0) >= 4 && !building.shop
        ? houseDoor(house.points)
        : null;
      if (door) {
        const landing = this.addDoorLanding(door, house.points, steps, paving, pavingColor);
        zone.bare.push(landing);
      }
      // The street side: the longest plot edge cut by a road.
      let front = null;
      plot.forEach((a, index) => {
        const b = plot[(index + 1) % plot.length];
        const length = Math.hypot(b.x - a.x, b.z - a.z);
        if (a.tag === "road" && length > 4 && (!front || length > front.length)) front = { a, b, length };
      });
      if (!front) continue;
      const t = normalize2(front.b.x - front.a.x, front.b.z - front.a.z);
      let n = { x: -t.z, z: t.x };
      if ((centre.x - front.a.x) * n.x + (centre.z - front.a.z) * n.z < 0) n = { x: -n.x, z: -n.z };
      const blocked = [];

      // Driveway: from the gate, 3 m wide, up to level with the middle of the house.
      const gateSpan = gateInterval(front, house.points);
      if (!gateSpan) continue;
      const [g0, g1] = gateSpan;
      const gate = (g0 + g1) / 2;
      const g = { x: front.a.x + t.x * gate, z: front.a.z + t.z * gate };
      const reach = Math.min(20, Math.max(3, (centre.x - g.x) * n.x + (centre.z - g.z) * n.z));
      const half = 1.4;
      const corner = (s, d) => ({ x: g.x + t.x * s + n.x * d, z: g.z + t.z * s + n.z * d });
      driveways.push([corner(-half, -0.3), corner(half, -0.3), corner(half, reach), corner(-half, reach)]);
      zone.bare.push(driveways.at(-1));
      // Path from the landing to the driveway.
      const path = door && gardenPath(door, { start: g, end: corner(0, reach), halfWidth: half }, house.points);
      if (path) {
        for (const quad of pathQuads(path, 0.5)) {
          paving.push({ quad, color: pavingColor });
          zone.bare.push(quad);
        }
        for (let d = 0; d < path.length; d++) blocked.push({ x: path[d].x, z: path[d].z, r: 1.5 });
      }
      for (let d = 0; d <= reach; d += 2) blocked.push({ x: g.x + n.x * d, z: g.z + n.z * d, r: 2 });

      // At the gate: waste bins inside the fence beside it, a mailbox on the street side.
      const free = (x, z, r) => insidePlot(x, z, 0.4) && clearOfHouse(x, z, 0.8) &&
        !blocked.some((item) => Math.hypot(item.x - x, item.z - z) < item.r + r);
      const along = (s, d) => ({ x: front.a.x + t.x * s + n.x * d, z: front.a.z + t.z * s + n.z * d });
      const towardStreet = Math.atan2(-n.x, -n.z);
      const props = this.pendingProps;
      if (props && random(50) < PROPS.gardenBins) {
        const side = random(51) < 0.5 ? -1 : 1;
        const count = 1 + Math.floor(random(52) * 3);
        for (let k = 0; k < count; k++) {
          const p = along(side < 0 ? g0 - 0.8 - k * 0.72 : g1 + 0.8 + k * 0.72, 0.75);
          if (!free(p.x, p.z, 0.4)) break;
          const lid = k === 0 ? 0 : 1 + Math.floor(random(53 + k) * (PROPS.binLids.length - 1));
          props.push({ type: `bin${lid}`, x: p.x, z: p.z, angle: towardStreet + (random(56 + k) - 0.5) * 0.3 });
          blocked.push({ x: p.x, z: p.z, r: 0.25 });
        }
      }
      if (props && random(57) < PROPS.mailbox) {
        const side = random(58) < 0.5 ? -1 : 1;
        const p = along(side < 0 ? g0 - 0.35 : g1 + 0.35, -0.2);
        if (this.roadDistance(p.x, p.z) > 0.6) props.push({ type: "mailbox", x: p.x, z: p.z, angle: towardStreet });
      }

      // Behind the house.
      const depth = Math.max(...house.points.map((p) => (p.x - centre.x) * -n.x + (p.z - centre.z) * -n.z));
      const behind = (d, s) => ({ x: centre.x - n.x * (depth + d) + t.x * s, z: centre.z - n.z * (depth + d) + t.z * s });
      let backUsed = 2;
      if (random(1) < 0.55) {
        const count = 2 + Math.floor(random(2) * 3);
        const offset = (random(3) - 0.5) * 6;
        let placed = 0;
        for (let k = 0; k < count; k++) {
          const s = offset + (k - (count - 1) / 2) * 1.9;
          const corners = [[-0.6, 0], [0.6, 0], [0.6, 3.6], [-0.6, 3.6]].map(([ds, dd]) => behind(backUsed + dd, s + ds));
          if (!corners.every((p) => insidePlot(p.x, p.z, 0.6) && clearOfHouse(p.x, p.z, 1))) continue;
          soil.push(corners);
          zone.bare.push(corners);
          placed++;
          for (let row = 0; row < 2; row++) {
            for (let along = 0; along < 6; along++) {
              const p = behind(backUsed + 0.35 + along * 0.58, s + (row - 0.5) * 0.55);
              plants.push({ x: p.x, z: p.z, scale: 0.7 + random(10 + k * 13 + row * 7 + along) * 0.6, kind: k % 3 });
            }
          }
          const mid = behind(backUsed + 1.8, s);
          blocked.push({ x: mid.x, z: mid.z, r: 2.2 });
        }
        if (placed) backUsed += 5;
      }
      if (random(4) < 0.4) {
        const s = (random(5) - 0.5) * 4;
        const a = behind(backUsed + 0.5, s - 2.2);
        const b = behind(backUsed + 0.5, s + 2.2);
        if (insidePlot(a.x, a.z, 0.8) && insidePlot(b.x, b.z, 0.8) && clearOfHouse(a.x, a.z, 1.5) && clearOfHouse(b.x, b.z, 1.5)) {
          lines.push({ a, b, n });
          blocked.push({ x: (a.x + b.x) / 2, z: (a.z + b.z) / 2, r: 3 });
        }
      }

      // A woodpile under its lean-to near the house, and a bench on the lawn facing the house.
      if (props && random(60) < PROPS.woodpile) {
        for (let attempt = 0; attempt < 6; attempt++) {
          const p = behind(0.9 + random(61 + attempt) * 2.5, (random(62 + attempt) - 0.5) * 8);
          const ends = [-1.3, 1.3].map((s) => ({ x: p.x + t.x * s, z: p.z + t.z * s }));
          if (![p, ...ends].every((q) => free(q.x, q.z, 0.5))) continue;
          props.push({ type: "woodpile", x: p.x, z: p.z, angle: towardStreet });
          blocked.push({ x: p.x, z: p.z, r: 1.6 });
          break;
        }
      }
      if (props && random(63) < PROPS.gardenBench) {
        for (let attempt = 0; attempt < 6; attempt++) {
          const p = behind(backUsed + 1 + random(64 + attempt) * 4, (random(65 + attempt) - 0.5) * 8);
          if (!free(p.x, p.z, 1.1)) continue;
          props.push({ type: "bench", x: p.x, z: p.z, angle: Math.atan2(n.x, n.z) + (random(66) - 0.5) * 0.6 });
          blocked.push({ x: p.x, z: p.z, r: 1.3 });
          break;
        }
      }

      // Fruit trees (apple, plum, cherry): small crowns, a little apart from everything.
      const wanted = 1 + Math.floor(random(6) * 3);
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of plot) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }
      for (let attempt = 0, planted = 0; attempt < 24 && planted < wanted; attempt++) {
        const x = minX + random(20 + attempt * 2) * (maxX - minX);
        const z = minZ + random(21 + attempt * 2) * (maxZ - minZ);
        if (!insidePlot(x, z, 1.6) || !clearOfHouse(x, z, 3.5)) continue;
        if (blocked.some((item) => Math.hypot(item.x - x, item.z - z) < item.r + 1.5)) continue;
        this.pendingGardenTrees.push({ x, z, scale: 0.42 + random(40 + attempt) * 0.2, leafType: "broadleaved", species: "fruit", seed: seed + attempt });
        blocked.push({ x, z, r: 3 });
        planted++;
      }
    }
    this.addGardenDetails(driveways, soil, plants, lines);
    this.addPlotSurfaces({ lawns, aprons, edgings, paving, steps });
  }

  /**
   * Landing in front of a door at `door` (houseDoor result): flush paving where the floor is
   * level with the ground, otherwise a concrete block up to the threshold with steps down
   * (risers of at most 18 cm, 30 cm treads). Pushes box geometries (absolute heights) to
   * `steps` and a flush quad to `paving`; returns the outline the landing and steps cover.
   */
  addDoorLanding(door, housePoints, steps, paving, pavingColor) {
    const width = 1.8;
    const depth = 1.1;
    const at = (s, d) => ({ x: door.x + door.along.x * s + door.out.x * d, z: door.z + door.along.z * s + door.out.z * d });
    const top = this.buildingBase(housePoints) + 0.03;
    let low = Infinity;
    for (const [s, d] of [[-width / 2, 0], [width / 2, 0], [-width / 2, depth], [width / 2, depth]]) {
      const p = at(s, d);
      low = Math.min(low, this.heightAt(p.x, p.z));
    }
    const rise = top - low;
    if (!Number.isFinite(rise) || rise < 0.08) {
      const quad = [at(-width / 2, 0), at(width / 2, 0), at(width / 2, depth), at(-width / 2, depth)];
      paving.push({ quad, color: pavingColor });
      return quad;
    }
    const count = Math.max(1, Math.ceil(rise / 0.18));
    const riser = rise / count;
    const angle = Math.atan2(door.along.x, door.along.z);
    const block = (from, to, height) => {
      const centre = at(0, (from + to) / 2);
      const bottom = low - 0.15;
      return new THREE.BoxGeometry(to - from, height - bottom, width).rotateY(angle)
        .translate(centre.x, (height + bottom) / 2, centre.z);
    };
    steps.push(block(0, depth, top));
    for (let k = 1; k < count; k++) steps.push(block(depth + (k - 1) * 0.3, depth + k * 0.3, top - k * riser));
    const reach = depth + (count - 1) * 0.3;
    return [at(-width / 2, 0), at(width / 2, 0), at(width / 2, reach), at(-width / 2, reach)];
  }

  /** Ground of the gardens built by addGardens: lawns, aprons, edgings, paths and steps. */
  addPlotSurfaces({ lawns, aprons, edgings, paving, steps }) {
    if (lawns.length) {
      const parts = lawns.map(({ points, tint, dry }) => {
        const geometry = new THREE.ShapeGeometry(new THREE.Shape(points.map((p) => new THREE.Vector2(p.x, p.z))));
        geometry.rotateX(Math.PI / 2);
        geometry.translate(0, 0.02, 0);
        // Mown and watered: greener than the land use around, some gardens a little drier.
        const color = new THREE.Color(0xe2efcc).lerp(new THREE.Color(0xf2ecd2), dry * 0.6).multiplyScalar(tint);
        const colors = new Float32Array(geometry.attributes.position.count * 3);
        for (let i = 0; i < colors.length; i += 3) colors.set([color.r, color.g, color.b], i);
        geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        return geometry;
      });
      const geometry = mergeGeometries(parts, false);
      for (const part of parts) part.dispose();
      const material = new THREE.MeshStandardMaterial({ vertexColors: true, ...this.textureSet("lawn"), roughness: 1, side: THREE.DoubleSide });
      material.userData.shader = "ground";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      mesh.name = "gardenLawns";
      makeGroundLayer(mesh, GROUND_ORDER.area + 2.5);
      this.scene.add(mesh);
    }
    const flat = (items, name, texture, order, uvScale) => {
      if (!items.length) return;
      const positions = [];
      const uvs = [];
      const colors = [];
      const color = new THREE.Color();
      for (const { quad, color: hex } of items) {
        color.setHex(hex ?? 0xffffff);
        for (const index of [0, 2, 1, 0, 3, 2]) {
          positions.push(quad[index].x, 0.04, quad[index].z);
          uvs.push(quad[index].x * uvScale, quad[index].z * uvScale);
          colors.push(color.r, color.g, color.b);
        }
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute("normal", new THREE.Float32BufferAttribute(new Float32Array(positions.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
      geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
      const material = new THREE.MeshStandardMaterial({ vertexColors: true, ...this.textureSet(texture), roughness: 1, side: THREE.DoubleSide });
      material.userData.shader = "wet";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      mesh.name = name;
      makeGroundLayer(mesh, order);
      this.scene.add(mesh);
    };
    flat(aprons.gravel.map(({ quad }) => ({ quad, color: 0xd6d2c8 })), "gardenGravel", "gravel", GROUND_ORDER.sport + 2, 1);
    flat([...aprons.paving, ...paving], "gardenPaving", "paving", GROUND_ORDER.sport + 0.5, 1 / 3);
    if (edgings.length) {
      // Concrete edging (obrzeże) round the apron, 6 cm wide and 5 cm proud of the ground.
      const strips = [];
      for (const ring of edgings) {
        const points = [...ring, ring[0]].map((p) => new THREE.Vector2(p.x, p.z));
        const strip = this.makeRoadStrip(points, 0.06, 0.05, 0.05, 0);
        if (strip) strips.push(strip);
      }
      if (strips.length) {
        const geometry = mergeGeometries(strips, false);
        for (const strip of strips) strip.dispose();
        const mesh = new THREE.Mesh(geometry, concreteMaterial({ color: 0xaaa69c, roughness: 0.9 }));
        mesh.receiveShadow = true;
        mesh.name = "gardenEdgings";
        this.scene.add(mesh);
      }
    }
    if (steps.length) {
      const geometry = mergeGeometries(steps.map((box) => {
        box.deleteAttribute("uv");
        return box.toNonIndexed();
      }), false);
      const mesh = new THREE.Mesh(geometry, concreteMaterial({ color: 0xb4b0a6, roughness: 0.85 }));
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = "doorSteps";
      mesh.userData.drape = "none";
      this.scene.add(mesh);
    }
  }

  addGardenDetails(driveways, soil, plants, lines) {
    if (driveways.length) {
      const positions = [];
      const uvs = [];
      for (const quad of driveways) {
        for (const index of [0, 2, 1, 0, 3, 2]) {
          positions.push(quad[index].x, 0.05, quad[index].z);
          uvs.push(quad[index].x / 3, quad[index].z / 3);
        }
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute("normal", new THREE.Float32BufferAttribute(new Float32Array(positions.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
      geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
      const material = new THREE.MeshStandardMaterial({ color: 0xc9c2b4, ...this.textureSet("paving"), roughness: 1, side: THREE.DoubleSide });
      material.userData.shader = "wet";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      makeGroundLayer(mesh, GROUND_ORDER.sport + 1);
      mesh.name = "driveways";
      this.scene.add(mesh);
    }
    if (soil.length) {
      // Raised beds: dark soil, 12 cm high, with a timber edge colour on the sides.
      const parts = soil.map((corners) => {
        const shape = new THREE.Shape(corners.map((p) => new THREE.Vector2(p.x, p.z)));
        const geometry = new THREE.ExtrudeGeometry(shape, { depth: 0.12, bevelEnabled: false });
        geometry.rotateX(Math.PI / 2);
        geometry.translate(0, 0.12, 0);
        const colors = new Float32Array(geometry.attributes.position.count * 3);
        const normals = geometry.attributes.normal;
        for (let i = 0; i < normals.count; i++) {
          const top = Math.abs(normals.getY(i)) > 0.5;
          colors.set(top ? [0.24, 0.17, 0.11] : [0.42, 0.3, 0.19], i * 3);
        }
        geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        geometry.deleteAttribute("uv");
        return geometry;
      });
      const mesh = new THREE.Mesh(mergeGeometries(parts, false), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide }));
      mesh.receiveShadow = true;
      mesh.name = "gardenBeds";
      this.scene.add(mesh);
    }
    if (plants.length) {
      // Lettuce, cabbage and leek-ish greens: low lumps in three shades.
      const geometry = new THREE.IcosahedronGeometry(0.16, 0).scale(1, 0.7, 1).translate(0, 0.16, 0);
      const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshStandardMaterial({ roughness: 0.8, flatShading: true }), plants.length);
      const shades = [0x5d8a3a, 0x7fa65a, 0x47703a].map((hex) => new THREE.Color(hex));
      const dummy = new THREE.Object3D();
      plants.forEach((plant, index) => {
        dummy.position.set(plant.x, 0, plant.z);
        dummy.rotation.set(0, plant.scale * 9, 0);
        dummy.scale.setScalar(plant.scale);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
        mesh.setColorAt(index, shades[plant.kind]);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.material.userData.shader = "crownWind";
      mesh.name = "gardenPlants";
      this.scene.add(mesh);
    }
    if (lines.length) {
      // Rotary-free washing line: two T-posts with three wires between them.
      const parts = [];
      for (const { a, b, n } of lines) {
        const angle = Math.atan2(b.x - a.x, b.z - a.z);
        const length = Math.hypot(b.x - a.x, b.z - a.z);
        for (const p of [a, b]) {
          parts.push(new THREE.CylinderGeometry(0.035, 0.035, 1.9, 6).translate(0, 0.95, 0).translate(p.x, 0, p.z));
          parts.push(new THREE.BoxGeometry(1.1, 0.05, 0.05).rotateY(angle).translate(p.x, 1.85, p.z));
        }
        for (const offset of [-0.45, 0, 0.45]) {
          const wire = new THREE.BoxGeometry(0.012, 0.012, length).rotateY(angle);
          wire.translate((a.x + b.x) / 2 + n.x * offset, 1.84, (a.z + b.z) / 2 + n.z * offset);
          parts.push(wire);
        }
      }
      for (const part of parts) part.deleteAttribute("uv");
      const mesh = new THREE.Mesh(mergeGeometries(parts.map((part) => part.toNonIndexed()), false),
        new THREE.MeshStandardMaterial({ color: 0x9aa0a2, roughness: 0.5, metalness: 0.5 }));
      mesh.castShadow = true;
      mesh.name = "clotheslines";
      this.scene.add(mesh);
    }
  }

  /** Front garden fences: concrete plinth, posts every ~2.5 m and a textured infill. */
  addFrontFences(groups) {
    const plinths = [];
    const posts = new Map();
    const plinthHeight = 0.3;
    const infillHeight = 1.05;
    const gatePosts = [];
    for (const group of groups) {
      const panels = [];
      for (const { points, postColor, gate, ends } of group.pieces) {
        if (gate) {
          // A gate leaf: the infill from just above the ground to the fence top, in a frame.
          const leaf = this.makeFenceGeometry(points, plinthHeight + infillHeight - 0.12, { base: 0.06, normalizedV: true });
          if (leaf) panels.push(leaf);
          const angle = Math.atan2(points[1].x - points[0].x, points[1].y - points[0].y);
          points.forEach((point, index) => {
            if (ends[index]) gatePosts.push({ x: point.x, z: point.y, color: postColor, angle });
          });
          continue;
        }
        const plinth = this.makeRoadStrip(points, 0.2, plinthHeight, plinthHeight, 0);
        if (plinth) plinths.push(plinth);
        const panel = this.makeFenceGeometry(points, infillHeight, { base: plinthHeight, normalizedV: true });
        if (panel) panels.push(panel);
        const [a, b] = points;
        const length = a.distanceTo(b);
        const count = Math.max(1, Math.round(length / 2.5));
        if (!posts.has(postColor)) posts.set(postColor, []);
        for (let k = 0; k <= count; k++) {
          const t = k / count;
          posts.get(postColor).push({ x: a.x + (b.x - a.x) * t, z: a.y + (b.y - a.y) * t, angle: Math.atan2(b.x - a.x, b.y - a.y) });
        }
      }
      if (!panels.length) continue;
      const geometry = mergeGeometries(panels, false);
      for (const panel of panels) panel.dispose();
      const material = new THREE.MeshStandardMaterial({
        color: group.color,
        map: this.textures[group.texture],
        alphaTest: 0.5,
        side: THREE.DoubleSide,
        roughness: group.texture === "fencePanel" ? 0.5 : 0.85,
        metalness: group.texture === "fencePanel" ? 0.4 : 0,
      });
      material.userData.shader = "fence";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
    if (plinths.length) {
      const geometry = mergeGeometries(plinths, false);
      for (const plinth of plinths) plinth.dispose();
      const mesh = new THREE.Mesh(geometry, concreteMaterial({ color: 0x9c988f, roughness: 0.9, side: THREE.DoubleSide }));
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
    const postGeometry = new THREE.BoxGeometry(0.26, plinthHeight + infillHeight + 0.1, 0.26).translate(0, (plinthHeight + infillHeight + 0.1) / 2, 0);
    // Gate posts: stouter masonry piers with a cap.
    for (const { x, z, color, angle } of gatePosts) {
      if (!posts.has(color)) posts.set(color, []);
      posts.get(color).push({ x, z, angle, scale: 1.45 });
    }
    for (const [color, list] of posts) {
      // Weathered concrete or wood: the concrete shader's grain and stains suit both.
      const mesh = new THREE.InstancedMesh(postGeometry, concreteMaterial({ color, roughness: 0.85 }), list.length);
      const dummy = new THREE.Object3D();
      list.forEach(({ x, z, angle, scale = 1 }, index) => {
        dummy.position.set(x, 0, z);
        dummy.rotation.set(0, angle, 0);
        dummy.scale.set(scale, scale > 1 ? 1.12 : 1, scale);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
  }

  /**
   * Reeds and bushes (wildPlants.js) where land uses meet: reeds along the drawn shores of
   * ponds and rivers and across wetlands, bushes on the outside of forest edges (okrajek), in
   * the undergrowth near them, on field margins and along river banks. Every spot is owned by
   * the tile holding it and depends only on world data, so tiles join seamlessly.
   */
  addWildPlants() {
    const rect = this.tileRect;
    if (!rect) return;
    const reedsConfig = WILD_PLANTS.reeds;
    const bushConfig = WILD_PLANTS.bushes;
    const areas = this.featuresNear(this.mapAreas ?? [], rect, 12);
    const grassAreas = this.featuresNear(this.mapAreas ?? [], rect, 30);
    const nearBuilding = (x, z) => this.nearTileBuilding(x, z, 1);
    const lerp = ([a, b], t) => a + (b - a) * t;
    const reeds = [];
    const bushes = [];
    const addReed = (spotX, spotZ) => {
      // Not a row: tufts wander off their spot and a few are missing.
      if (positionHash(spotX, spotZ, 12) < 0.2) return;
      const x = spotX + (positionHash(spotX, spotZ, 13) - 0.5) * 0.8;
      const z = spotZ + (positionHash(spotX, spotZ, 14) - 0.5) * 0.8;
      if (!this.isInTile(x, z) || this.roadDistance(x, z) < 1.2 || nearBuilding(x, z)) return;
      reeds.push({ x, z, height: lerp(reedsConfig.height, positionHash(x, z, 4)), width: 0.8 + positionHash(x, z, 5) * 0.6 });
    };
    const addBush = (x, z, sizeScale = 1) => {
      if (!this.isInTile(x, z) || this.roadDistance(x, z) < 1.5 || nearBuilding(x, z)) return;
      if (this.isWaterAt(x, z, 0.4)) return;
      bushes.push({ x, z, size: lerp(bushConfig.size, positionHash(x, z, 6)) * sizeScale });
    };
    const inTileBox = (box, margin) => box.maxX >= rect.minX - margin && box.minX <= rect.maxX + margin &&
      box.maxZ >= rect.minZ - margin && box.minZ <= rect.maxZ + margin;

    for (const area of areas) {
      const feature = this.localFeature(area);
      if (!inTileBox(feature, 4) || feature.points.length < 4) continue;
      const ring = feature.points;
      const drawn = warpRing(ring, this.areaWarpAmplitude(area));
      if (area.kind === "water") {
        // Reeds at the drawn shore, from the bank into the shallows, in clumps.
        for (const spot of ringSpots(drawn, reedsConfig.step,
          (x, z) => -lerp(reedsConfig.reach, positionHash(x, z, 1)),
          (x, z) => inClump(x, z, reedsConfig.clump, reedsConfig.cover, 11))) {
          addReed(spot.x, spot.z);
        }
      } else if (area.kind === "wetland") {
        const minX = Math.max(rect.minX, feature.minX);
        const maxX = Math.min(rect.maxX, feature.maxX);
        const minZ = Math.max(rect.minZ, feature.minZ);
        const maxZ = Math.min(rect.maxZ, feature.maxZ);
        if (minX >= maxX || minZ >= maxZ) continue;
        for (const spot of gridSpots(minX, maxX, minZ, maxZ, reedsConfig.wetlandStep, 21, (x, z) =>
          inClump(x, z, reedsConfig.clump, reedsConfig.wetlandCover, 12) && this.insideWarpedArea(area, feature, x, z))) {
          addReed(spot.x, spot.z);
        }
      } else if (area.kind === "forest") {
        // Okrajek: shrubs just outside the drawn edge, where grass grows (not on roads or crops).
        for (const spot of ringSpots(drawn, bushConfig.forestStep,
          (x, z) => lerp(bushConfig.forestOutside, positionHash(x, z, 2)),
          (x, z) => inClump(x, z, 18, bushConfig.forestCover, 13))) {
          if (this.isInTile(spot.x, spot.z) && this.grassAt(spot.x, spot.z, grassAreas) >= 0) addBush(spot.x, spot.z);
        }
        // Undergrowth: younger, smaller shrubs among the trees near the edge.
        const minX = Math.max(rect.minX, feature.minX);
        const maxX = Math.min(rect.maxX, feature.maxX);
        const minZ = Math.max(rect.minZ, feature.minZ);
        const maxZ = Math.min(rect.maxZ, feature.maxZ);
        if (minX >= maxX || minZ >= maxZ) continue;
        for (const spot of gridSpots(minX, maxX, minZ, maxZ, bushConfig.undergrowthStep, 31, (x, z) =>
          inClump(x, z, 22, bushConfig.undergrowthCover, 14) && this.insideWarpedArea(area, feature, x, z) &&
          distanceToRing(x, z, ring) < bushConfig.undergrowthDepth)) {
          addBush(spot.x, spot.z, 0.75);
        }
      } else if (area.kind === "farmland") {
        // Now and then a shrub on the field margin (miedza), in loose groups.
        for (const spot of ringSpots(ring, bushConfig.fieldStep, () => -WORLD.fieldMarginWidth * 0.5,
          (x, z) => inClump(x, z, 30, bushConfig.fieldCover, 15))) {
          if (this.isInTile(spot.x, spot.z) && this.grassAt(spot.x, spot.z, grassAreas) >= 0) addBush(spot.x, spot.z, 0.85);
        }
      }
    }

    for (const waterway of this.featuresNear(this.mapWaterways ?? [], rect, 12)) {
      if (waterway.tunnel) continue;
      const points = this.localFeature(waterway).points;
      const halfWidth = (waterway.width ?? 3) / 2;
      for (const spot of lineSpots(points, reedsConfig.step,
        (x, z, side) => halfWidth + lerp([-0.4, 0.5], positionHash(x, z, side + 7)),
        (x, z, side) => inClump(x, z + side * 50, reedsConfig.clump, reedsConfig.riverCover, 16))) {
        addReed(spot.x, spot.z);
      }
      for (const spot of lineSpots(points, bushConfig.riverStep,
        (x, z, side) => halfWidth + lerp([1.4, 3.6], positionHash(x, z, side + 9)),
        (x, z, side) => inClump(x, z + side * 50, 20, bushConfig.riverCover, 17))) {
        if (this.isInTile(spot.x, spot.z) && this.grassAt(spot.x, spot.z, grassAreas) >= 0) addBush(spot.x, spot.z);
      }
    }

    const tint = new THREE.Color();
    const palette = (list) => list.map((hex) => new THREE.Color(hex));
    const dummy = new THREE.Object3D();
    const instanced = (items, geometry, material, place, colors, castShadow) => {
      if (!items.length) return;
      const mesh = new THREE.InstancedMesh(geometry, material, items.length);
      items.forEach((item, index) => {
        place(item, dummy);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
        mesh.setColorAt(index, tint.copy(colors[Math.floor(positionHash(item.x, item.z, 3) * colors.length)]));
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    };
    const reedMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide });
    reedMaterial.userData.shader = "crownWind";
    instanced(reeds, reedTuftGeometry(), reedMaterial, (reed, target) => {
      target.position.set(reed.x, -0.05, reed.z);
      target.rotation.set(0, positionHash(reed.x, reed.z, 8) * Math.PI * 2, 0);
      target.scale.set(reed.width, reed.height, reed.width);
    }, palette(WILD_PLANTS.colors.reeds), false);
    const bushMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 });
    bushMaterial.userData.shader = "crownWind";
    instanced(bushes, bushGeometry(), bushMaterial, (bush, target) => {
      const stretch = 0.85 + positionHash(bush.x, bush.z, 10) * 0.35;
      target.position.set(bush.x, -0.05, bush.z);
      target.rotation.set(0, positionHash(bush.x, bush.z, 9) * Math.PI * 2, 0);
      target.scale.set(bush.size * stretch, bush.size * (0.85 + positionHash(bush.x, bush.z, 11) * 0.5), bush.size / stretch);
    }, palette(WILD_PLANTS.colors.bushes), true);
  }

  /** Whether (x, z) lies in or within `margin` m of a building or obstacle footprint of the tile. */
  nearTileBuilding(x, z, margin) {
    if (this.footprintCache?.source !== this.mapBuildings) {
      const footprints = (this.mapBuildings ?? []).map((building) => {
        const points = building.points.map((point) => this.geoToLocal(point.lon, point.lat));
        const xs = points.map((point) => point.x);
        const zs = points.map((point) => point.z);
        return { points, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
      });
      this.footprintCache = { source: this.mapBuildings, footprints };
    }
    return this.footprintCache.footprints.some((footprint) =>
      x > footprint.minX - margin && x < footprint.maxX + margin && z > footprint.minZ - margin && z < footprint.maxZ + margin &&
      (pointInPolygon(x, z, footprint.points) || distanceToRing(x, z, footprint.points) < margin));
  }

  /**
   * Everyday objects (props.js): those gathered by addGardens (bins, mailboxes, woodpiles,
   * garden benches) plus round bales on some hay meadows, benches with litter bins along park
   * paths and hunting stands at forest edges facing open land. Seeded by world positions.
   */
  addProps(ways) {
    const rect = this.tileRect;
    if (!rect) return;
    const props = [...(this.pendingProps ?? [])];
    const areas = this.featuresNear(this.mapAreas ?? [], rect, 8);
    const grassAreas = this.featuresNear(this.mapAreas ?? [], rect, 30);
    const openRing = (points) => {
      const last = points.at(-1);
      return points.length > 3 && points[0].x === last.x && points[0].z === last.z ? points.slice(0, -1) : points;
    };

    // Round bales on some hay meadows: short rows along the mowing direction.
    const baleStep = Math.sqrt(10000 / Math.max(0.1, PROPS.balesPerHectare));
    for (const area of areas) {
      if (area.kind !== "farmland") continue;
      const feature = this.localFeature(area);
      const ring = openRing(feature.points);
      const crop = fieldCrop(ring);
      if (crop.crop !== 4 || positionHash(ring[0].x, ring[0].z, 40) > PROPS.baleFields) continue;
      const minX = Math.max(rect.minX, feature.minX);
      const maxX = Math.min(rect.maxX, feature.maxX);
      const minZ = Math.max(rect.minZ, feature.minZ);
      const maxZ = Math.min(rect.maxZ, feature.maxZ);
      if (minX >= maxX || minZ >= maxZ) continue;
      const wrapped = positionHash(ring[0].x, ring[0].z, 41) < 0.4;
      const angle = Math.atan2(crop.dirX, crop.dirZ);
      for (const spot of gridSpots(minX, maxX, minZ, maxZ, baleStep, 43, (x, z) =>
        pointInPolygon(x, z, ring) && distanceToRing(x, z, ring) > 6)) {
        const count = 1 + Math.floor(positionHash(spot.x, spot.z, 44) * 3);
        for (let k = 0; k < count; k++) {
          const x = spot.x + crop.dirX * k * 2.1;
          const z = spot.z + crop.dirZ * k * 2.1;
          if (!this.isInTile(x, z) || !pointInPolygon(x, z, ring) || this.roadDistance(x, z) < 3) continue;
          props.push({ type: wrapped ? "baleWrapped" : "bale", x, z, angle: angle + (positionHash(x, z, 45) - 0.5) * 0.5 });
        }
      }
    }

    // Park paths: benches facing the path now and then, every other one with a litter bin.
    const parks = areas.filter((area) => ["park", "cemetery", "recreation", "plaza"].includes(area.kind));
    if (parks.length) {
      const pathTypes = new Set(["footway", "path", "pedestrian", "cycleway"]);
      for (const way of ways) {
        if (!pathTypes.has(way.type) || way.bridge || way.tunnel) continue;
        const half = (way.width ?? 2) / 2;
        const spots = lineSpots(this.localFeature(way).points, 4, () => half + 0.85,
          (x, z, side) => positionHash(x, z, 46 + side) < 4 / PROPS.benchSpacing / 2);
        for (const spot of spots) {
          if (!this.isInTile(spot.x, spot.z) || this.nearTileBuilding(spot.x, spot.z, 1.5)) continue;
          if (!parks.some((park) => this.insideWarpedArea(park, this.localFeature(park), spot.x, spot.z))) continue;
          if (this.roadDistance(spot.x, spot.z) < 2) continue;
          if (props.some((prop) => prop.type === "bench" && Math.hypot(prop.x - spot.x, prop.z - spot.z) < 8)) continue;
          props.push({ type: "bench", x: spot.x, z: spot.z, angle: Math.atan2(-spot.nx, -spot.nz) });
          if (positionHash(spot.x, spot.z, 48) < 0.5) {
            props.push({ type: "litterBin", x: spot.x + spot.nz * 1.3, z: spot.z - spot.nx * 1.3, angle: Math.atan2(-spot.nx, -spot.nz) });
          }
        }
      }
    }

    // Hunting stands (ambony) just outside forest edges, looking out over open land.
    const standChance = 10 / Math.max(10, PROPS.huntingStandSpacing);
    for (const area of areas) {
      if (area.kind !== "forest") continue;
      const feature = this.localFeature(area);
      const drawn = warpRing(openRing(feature.points), this.areaWarpAmplitude(area));
      for (const spot of ringSpots(drawn, 10, () => 4, (x, z) => positionHash(x, z, 49) < standChance)) {
        if (!this.isInTile(spot.x, spot.z) || this.nearTileBuilding(spot.x, spot.z, 25)) continue;
        if (this.roadDistance(spot.x, spot.z) < 12 || this.isWaterAt(spot.x, spot.z, 3)) continue;
        const outX = spot.x - spot.baseX;
        const outZ = spot.z - spot.baseZ;
        // Open land in front: grass or a field 20 m out.
        const ahead = { x: spot.x + outX * 5, z: spot.z + outZ * 5 };
        const out = {};
        this.grassAt(ahead.x, ahead.z, grassAreas, out);
        if (this.grassAt(spot.x, spot.z, grassAreas) < 0 || !(out.kind === null || out.kind === "farmland" || out.kind === "grass")) continue;
        props.push({ type: "huntingStand", x: spot.x, z: spot.z, angle: Math.atan2(outX, outZ) });
      }
    }
    if (!props.length) return;

    const factories = {
      mailbox: mailboxGeometry,
      woodpile: woodpileGeometry,
      bench: benchGeometry,
      litterBin: litterBinGeometry,
      bale: () => baleGeometry(false),
      baleWrapped: () => baleGeometry(true),
      huntingStand: huntingStandGeometry,
    };
    PROPS.binLids.forEach((lid, index) => {
      factories[`bin${index}`] = () => wheelieBinGeometry(lid);
    });
    const byType = new Map();
    for (const prop of props) {
      if (!factories[prop.type]) continue;
      if (!byType.has(prop.type)) byType.set(prop.type, []);
      byType.get(prop.type).push(prop);
    }
    const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 });
    const dummy = new THREE.Object3D();
    for (const [type, list] of byType) {
      const mesh = new THREE.InstancedMesh(factories[type](), material, list.length);
      list.forEach((prop, index) => {
        dummy.position.set(prop.x, 0, prop.z);
        dummy.rotation.set(0, prop.angle ?? 0, 0);
        dummy.scale.setScalar(1);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = `props:${type}`;
      this.scene.add(mesh);
    }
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

  /**
   * Fences: alpha-tested chain-link panels between steel posts, with a top rail and a tension
   * wire at the bottom. `color` picks the mesh coating (galvanised or green PVC), `plinth` (m)
   * stands the mesh on a concrete board (podmurówka).
   */
  addFences(fences) {
    const panels = new Map();
    const posts = new Map();
    const rails = new Map();
    const plinths = [];
    for (const { points, height, color = FENCE_MESH_COLORS.galvanised, plinth = 0 } of fences) {
      const geometry = this.makeFenceGeometry(points, height - plinth, { base: plinth });
      if (geometry) {
        if (!panels.has(color)) panels.set(color, []);
        panels.get(color).push(geometry);
      }
      if (plinth > 0) {
        const board = this.makeRoadStrip(points, 0.06, plinth, plinth, 0);
        if (board) plinths.push(board);
      }
      if (!posts.has(color)) posts.set(color, []);
      if (!rails.has(color)) rails.set(color, []);
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1];
        const b = points[index];
        const length = a.distanceTo(b);
        if (length < 0.05) continue;
        const angle = Math.atan2(b.x - a.x, b.y - a.y);
        // Top rail and bottom tension wire: thin boxes along the whole run.
        for (const [y, thickness] of [[height - 0.02, 0.034], [plinth + 0.06, 0.008]]) {
          rails.get(color).push(new THREE.BoxGeometry(thickness, thickness, length).rotateY(angle)
            .translate((a.x + b.x) / 2, y, (a.y + b.y) / 2));
        }
        const steps = Math.max(1, Math.ceil(length / 2.5));
        for (let step = index === 1 ? 0 : 1; step <= steps; step++) {
          const t = step / steps;
          const x = a.x + (b.x - a.x) * t;
          const z = a.y + (b.y - a.y) * t;
          if (this.isInTile(x, z)) posts.get(color).push({ x, z, height });
        }
      }
    }
    const steel = (color) => new THREE.MeshStandardMaterial({
      color: color === FENCE_MESH_COLORS.galvanised ? 0x8d9290 : color,
      roughness: color === FENCE_MESH_COLORS.galvanised ? 0.4 : 0.6,
      metalness: color === FENCE_MESH_COLORS.galvanised ? 0.6 : 0.1,
    });
    for (const [color, list] of panels) {
      const geometry = mergeGeometries(list, false);
      for (const panel of list) panel.dispose();
      const coated = color !== FENCE_MESH_COLORS.galvanised;
      const material = new THREE.MeshStandardMaterial({
        color: coated ? color : 0xffffff,
        map: this.textures.fence,
        alphaTest: 0.5,
        side: THREE.DoubleSide,
        roughness: coated ? 0.6 : 0.45,
        metalness: coated ? 0.1 : 0.5,
      });
      material.userData.shader = "fence";
      const mesh = new THREE.Mesh(geometry, material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.detail = true;
      this.scene.add(mesh);
    }
    for (const [color, list] of rails) {
      if (!list.length) continue;
      for (const rail of list) rail.deleteAttribute("uv");
      const mesh = new THREE.Mesh(mergeGeometries(list.map((rail) => rail.toNonIndexed()), false), steel(color));
      mesh.castShadow = true;
      mesh.userData.detail = true;
      this.scene.add(mesh);
    }
    if (plinths.length) {
      const geometry = mergeGeometries(plinths, false);
      for (const board of plinths) board.dispose();
      const mesh = new THREE.Mesh(geometry, concreteMaterial({ color: 0xa6a299, roughness: 0.9, side: THREE.DoubleSide }));
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.detail = true;
      this.scene.add(mesh);
    }
    for (const [color, list] of posts) {
      if (!list.length) continue;
      const mesh = new THREE.InstancedMesh(
        new THREE.CylinderGeometry(0.024, 0.024, 1, 6).translate(0, 0.5, 0),
        steel(color),
        list.length
      );
      const dummy = new THREE.Object3D();
      list.forEach(({ x, z, height }, index) => {
        dummy.position.set(x, 0, z);
        dummy.scale.set(1.0, height + 0.05, 1.0);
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
  addChurchTowers(buildings, target) {
    const churches = buildings.filter((building) =>
      ["church", "cathedral", "chapel"].includes(building.kind) && building.points.length >= 4
    );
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
      const base = this.buildingBase(footprint);
      const pieces = [];
      const piece = (geometry, color) => {
        colorizeGeometry(geometry, color);
        pieces.push(geometry);
        return geometry;
      };
      const style = this.buildingStyles?.get(church.id ?? 1);
      const tower = piece(new THREE.BoxGeometry(size, towerHeight, size).translate(0, towerHeight / 2, 0),
        style?.wall ?? church.color ?? 0xc3b69e);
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
      const collider = tower.clone().rotateY(rotation).translate(towerX, base, towerZ).toNonIndexed();
      for (const geometry of pieces) {
        geometry.rotateY(rotation).translate(towerX, base, towerZ);
        target.push({ part: asBuildingPart(geometry, { kind: SURFACE.plain, color: 0xffffff, uv: false }), x: towerX, z: towerZ });
      }
      this.physics?.addTrimesh?.(
        new Float32Array(collider.attributes.position.array),
        Uint32Array.from({ length: collider.attributes.position.count }, (_, index) => index),
        { friction: 0.1, restitution: 0 }
      );
    }
  }

  /**
   * Building walls as one quad per footprint edge (courtyard rings included), with the
   * attributes the facade shader needs: metres along the wall and up (uv), wall length,
   * per-building seed and flags, and window layout parameters.
   */
  buildWallGeometry(footprint, building, style, kind) {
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
    const windows = style.windows && (style.archetype === "industrial" || !NO_WINDOW_KINDS.has(kind));
    let longestEdge = -1;
    let longest = 0;
    footprint.forEach((a, edge) => {
      const b = footprint[(edge + 1) % footprint.length];
      const length = Math.hypot(b.x - a.x, b.z - a.z);
      if (length > longest) {
        longest = length;
        longestEdge = edge;
      }
    });
    const doorEdge = RESIDENTIAL_KINDS.has(kind) && height >= 4 && !style.shopfront ? longestEdge : -1;
    const seed = Math.floor(deterministicUnit(building.id ?? 1) * 997);

    const positions = [];
    const normals = [];
    const uvs = [];
    const facade = [];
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
        const outer = ringIndex === 0;
        const flags = style.material +
          (windows ? 8 : 0) +
          (outer && edge === doorEdge ? 16 : 0) +
          (inside ? 32 : 0) +
          (outer && style.shopfront && length >= Math.max(5, longest * 0.5) ? 128 : 0) +
          (outer && style.gate && edge === longestEdge && length >= 8 ? 256 : 0);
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
          facade.push(t, length, seed, flags);
        }
      }
    });
    if (!positions.length) return null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setAttribute("facade", new THREE.Float32BufferAttribute(facade, 4));
    this.setFacadeConstants(geometry, style, height);
    return geometry;
  }

  /**
   * Runs `build` and flags every mesh it adds as a near-distance detail (tile LOD). `tier`
   * "near" hides it sooner, "far" shows it only where the "near" details are hidden
   * (tileStreamer.js).
   */
  asDetail(build, tier = null) {
    const before = this.scene.children.length;
    const mark = () => {
      for (const child of this.scene.children.slice(before)) {
        child.traverse((object) => {
          object.userData.detail = true;
          if (tier) object.userData.detailTier = tier;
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
  addCastleTowers(buildings, target) {
    for (const castle of buildings) {
      if (castle.historic !== "castle" && castle.kind !== "castle") continue;
      const footprint = castle.points.map((point) => this.geoToLocal(point.lon, point.lat));
      if (footprint.length > 1 && Math.hypot(footprint[0].x - footprint.at(-1).x, footprint[0].z - footprint.at(-1).z) < 0.1) {
        footprint.pop();
      }
      if (footprint.length < 4) continue;
      const castleBase = this.buildingBase(footprint);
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
      const facadeColor = this.buildingStyles?.get(castle.id ?? 1)?.wall ?? castle.color ?? 0xd9cfb8;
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
        const collider = pieces[0][0].clone().translate(point.x, castleBase, point.z).toNonIndexed();
        for (const [geometry, color] of pieces) {
          geometry.translate(point.x, castleBase, point.z);
          target.push({ part: asBuildingPart(geometry, { kind: SURFACE.plain, color, uv: false }), x: point.x, z: point.z });
        }
        this.physics?.addTrimesh?.(
          new Float32Array(collider.attributes.position.array),
          Uint32Array.from({ length: collider.attributes.position.count }, (_, index) => index),
          { friction: 0.1, restitution: 0 }
        );
      }
    }
  }

  /** Chain-link fence panel: vertical quads with UVs in metres (u along, v up). */
  makeFenceGeometry(points, height, { base = 0, normalizedV = false } = {}) {
    const positions = [];
    const uvs = [];
    let distance = 0;
    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1];
      const b = points[index];
      const length = a.distanceTo(b);
      if (length < 0.05) continue;
      const top = base + height;
      const v = normalizedV ? 1 : height;
      const quad = [
        [a.x, base, a.y, distance, 0], [b.x, base, b.y, distance + length, 0], [b.x, top, b.y, distance + length, v],
        [a.x, base, a.y, distance, 0], [b.x, top, b.y, distance + length, v], [a.x, top, a.y, distance, v],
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
