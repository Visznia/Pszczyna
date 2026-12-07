import * as THREE from "three";
import { tunable } from "./tuning.js";

/**
 * Looks of a building: which kind of building it reads as (house, tenement, block of flats,
 * shop, hall, church, shed), its wall material and colours, window layout and roof covering.
 *
 * OSM rarely tags colours or materials (the Pszczyna export has none), so everything not
 * tagged is picked deterministically from the building id, from palettes typical of
 * Silesian towns. The choices travel to the GPU as per-vertex attributes of one shared
 * building material (see the `building` patch in materialShaders.js).
 */

/** Surface kinds of the building material (attribute `surface.x`). */
export const SURFACE = {
  wall: 0,
  roof: 1,
  plinth: 2,
  plain: 3,
  solar: 4,
  door: 5,
  awning: 6,
};

/** Wall materials (low bits of `facade.w`). */
export const WALL = { plaster: 0, brick: 1, wood: 2, panel: 3, metal: 4 };

/** Window layouts (attribute `surface.w`). */
export const WINDOW = { standard: 0, tall: 1, wide: 2, ribbon: 3, arched: 4, shopfront: 5 };

/** Frame colours (attribute `surface.y` on walls); the shader holds the same list. */
export const TRIM = { white: 0, cream: 1, brown: 2, anthracite: 3, green: 4, aluminium: 5, oak: 6 };

/** Roof coverings (attribute `surface.y` on roofs). */
export const ROOF = { tiles: 0, metal: 1, membrane: 2, gravel: 3 };

/** game.json "buildings": wall, roof, door and chimney palettes ("#rrggbb") and the OSM building
 * kinds read as each archetype. */
const BUILDINGS = tunable("buildings", {
  palettes: {
    house: [0xf1ece0, 0xece3cf, 0xe9dcb8, 0xe6d3a3, 0xdcc9a6, 0xd8d3c8, 0xc9c2b5, 0xe3c0a4, 0xedd5b8,
      0xcdd2b8, 0xdfc58e, 0xb9b3a8, 0xa8a39a, 0xf4f1ea],
    tenement: [0xe8d08a, 0xd9ad64, 0xe0a58f, 0xc8d4a6, 0xcfd9d8, 0xefe2c0, 0xcf9573, 0xd3c2c8, 0xf0e9dc,
      0xe6c79b, 0xb9c9c0, 0xd8b98a],
    block: [0xe9e6de, 0xd9d6ce, 0xcfccc4, 0xe5dccb, 0xc4c3bd, 0xeee8d6],
    blockAccent: [0xe3a457, 0xe8c45e, 0x9cbf86, 0x8fb2d3, 0xc98763, 0xa79fc9, 0xd77a6c, 0x7fb5ad],
    commercial: [0xe8e6e1, 0xcfd1d0, 0xb5b8b8, 0xe3d8c6, 0x9ea4a8, 0xd9cbb3],
    metal: [0x9ea3a3, 0xc2c4c0, 0x8f9fab, 0x8fa39a, 0xc3b9a2, 0xd9dad6, 0x7d8a96, 0xa5a08f],
    brick: [0xa4553d, 0x934a36, 0x8a4434, 0xb0654a, 0x7d4b38, 0xc79b6a, 0x9c6048],
    wood: [0x8c6a4b, 0x6e5139, 0x5a4636, 0x9a7a55, 0x7a3c2e, 0x4f4a42],
    public: [0xe8dcc0, 0xe6d6a8, 0xd6d0c4, 0xefe9dc, 0xdcc29a, 0xd9c7b0],
    shed: [0xbdb6a8, 0xa9a397, 0xcfc6b2, 0xd8cfbb, 0xc2bba9],
    roofTiles: [0xa4553d, 0xb5603f, 0x9a4a35, 0x7e3b2e, 0x8a5a48, 0xa85c45, 0x5e4235, 0x4a3a31, 0x6b4c3b,
      0x3f4144, 0x55595c, 0x34373a],
    roofMetal: [0x4a4e52, 0x8b3d30, 0x4f5f4f, 0x8a8f92, 0x5b4a40, 0x3c4045],
    roofFlat: [0x6d6d69, 0x5a5a57, 0x7d7a73, 0x4b4b4b, 0x8a857c, 0x63625d],
    door: [0x49392e, 0x624633, 0x3e4543, 0x2f3336, 0x8a5a33, 0x3f5546, 0x7a2f2a, 0xe8e6df],
    chimney: [0x9a5545, 0x795b50, 0xa66c52, 0x8d8a83, 0x5d5b58],
    church: [0xf0ebe0, 0xe8dcc0, 0xe6d6a8],
  },
  tenementKinds: new Set(["yes", "residential", "apartments", "retail", "commercial", "office", "hotel"]),
  commercialKinds: new Set(["retail", "commercial", "supermarket", "office", "kiosk", "hotel", "mall"]),
  industrialKinds: new Set(["industrial", "warehouse", "manufacture", "factory", "hangar", "storage_tank"]),
  publicKinds: new Set([
    "school", "kindergarten", "public", "civic", "townhall", "hospital", "government", "train_station",
    "university", "college", "transportation", "sports_centre", "sports_hall", "fire_station",
  ]),
  churchKinds: new Set(["church", "chapel", "cathedral"]),
  farmKinds: new Set(["barn", "farm_auxiliary", "stable", "cowshed", "sty"]),
  shedKinds: new Set([
    "garage", "garages", "shed", "carport", "hut", "outbuilding", "allotment_house", "service", "roof",
    "construction", "ruins",
  ]),
});
const PALETTES = BUILDINGS.palettes;
const TENEMENT_KINDS = BUILDINGS.tenementKinds;
const COMMERCIAL_KINDS = BUILDINGS.commercialKinds;
const INDUSTRIAL_KINDS = BUILDINGS.industrialKinds;
const PUBLIC_KINDS = BUILDINGS.publicKinds;
const CHURCH_KINDS = BUILDINGS.churchKinds;
const FARM_KINDS = BUILDINGS.farmKinds;
const SHED_KINDS = BUILDINGS.shedKinds;

const TAGGED_WALL = { brick: WALL.brick, wood: WALL.wood, timber_framing: WALL.plaster, concrete: WALL.panel,
  metal: WALL.metal, plaster: WALL.plaster, stone: WALL.plaster, sandstone: WALL.plaster };
const TAGGED_ROOF = { roof_tiles: ROOF.tiles, tile: ROOF.tiles, tiles: ROOF.tiles, clay: ROOF.tiles, slate: ROOF.tiles,
  metal: ROOF.metal, tin: ROOF.metal, copper: ROOF.metal, steel: ROOF.metal, tar_paper: ROOF.membrane,
  asphalt: ROOF.membrane, concrete: ROOF.membrane, gravel: ROOF.gravel, eternit: ROOF.tiles };

function unit(seed) {
  const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
}

function pick(list, value) {
  return list[Math.min(list.length - 1, Math.floor(value * list.length))];
}

/** `hex` brightened or darkened by `factor` and pushed towards `towards` by `mix`. */
export function shadeColor(hex, factor, towards = null, mix = 0) {
  const color = new THREE.Color(hex);
  if (towards !== null) color.lerp(new THREE.Color(towards), mix);
  color.multiplyScalar(factor);
  color.r = Math.min(1, color.r);
  color.g = Math.min(1, color.g);
  color.b = Math.min(1, color.b);
  return color.getHex();
}

/** Small per-building tint and brightness change, so neighbours with one palette entry differ. */
function jitter(hex, seed, amount = 1) {
  const color = new THREE.Color(hex);
  const brightness = 1 + (unit(seed) - 0.5) * 0.12 * amount;
  const warm = (unit(seed + 7) - 0.5) * 0.05 * amount;
  color.r = Math.min(1, color.r * brightness * (1 + warm));
  color.g = Math.min(1, color.g * brightness);
  color.b = Math.min(1, color.b * brightness * (1 - warm));
  return color.getHex();
}

/**
 * Which kind of building this reads as. `dense` counts tall neighbours within 60 m: a
 * compact block of 3–5 storey buildings is an old town of tenements, a lone one a villa.
 */
export function buildingArchetype(building, kind, { house, shed, area, dense = 0 }) {
  const height = building.height;
  if (CHURCH_KINDS.has(kind)) return "church";
  if (FARM_KINDS.has(kind)) return "farm";
  if (shed || SHED_KINDS.has(kind)) return "shed";
  if (INDUSTRIAL_KINDS.has(kind)) return "industrial";
  if (["yes", "service"].includes(kind) && height <= 11 && area > 900) return "industrial";
  if (PUBLIC_KINDS.has(kind)) return "public";
  if (house) return "house";
  if (kind === "apartments" && height >= 11) return "block";
  if (TENEMENT_KINDS.has(kind) && height >= 7.5 && height <= 22 && dense >= 6 && area < 1200) return "tenement";
  if (COMMERCIAL_KINDS.has(kind) || building.shop) return "commercial";
  if (height >= 11) return "block";
  if (area > 600 && height <= 9) return "commercial";
  return "house";
}

/**
 * Complete style of one building. `context` gives `{ house, shed, area, dense }` from the
 * massing; tagged OSM values (material, colour) always win over the generated ones.
 */
export function buildingStyle(building, kind, context) {
  const id = building.id ?? 1;
  const r = (salt) => unit(id * 0.7311 + salt);
  const archetype = buildingArchetype(building, kind, context);
  const height = building.height;
  const taggedMaterial = String(building.buildingMaterial ?? "").toLowerCase();
  const taggedRoof = String(building.roofMaterial ?? "").toLowerCase();
  const style = {
    archetype,
    material: WALL.plaster,
    wall: 0xe0d6c4,
    accent: null,
    trim: TRIM.white,
    ornament: 0,
    window: WINDOW.standard,
    spacing: 4.2,
    windowWidth: 1.1,
    windowHeight: 1.35,
    storey: 3.0,
    roof: 0xa4553d,
    roofCover: ROOF.tiles,
    door: pick(PALETTES.door, r(41)),
    chimney: pick(PALETTES.chimney, r(43)),
    solar: false,
    balconies: true,
    windows: building.windows !== false,
  };
  const wallFrom = (palette, salt = 11) => jitter(pick(palette, r(salt)), id + salt);

  switch (archetype) {
    case "house": {
      const m = r(1);
      style.material = m < 0.17 ? WALL.brick : m < 0.2 ? WALL.wood : WALL.plaster;
      style.wall = style.material === WALL.brick ? wallFrom(PALETTES.brick) : style.material === WALL.wood
        ? wallFrom(PALETTES.wood) : wallFrom(PALETTES.house);
      style.trim = pick([TRIM.white, TRIM.white, TRIM.white, TRIM.white, TRIM.anthracite, TRIM.anthracite, TRIM.brown,
        TRIM.oak, TRIM.green], r(2));
      const modern = r(3) < 0.3;
      style.window = modern ? WINDOW.wide : WINDOW.standard;
      style.spacing = 3.6 + r(4) * 1.1;
      style.windowWidth = modern ? 1.6 + r(5) * 0.5 : 1.0 + r(5) * 0.3;
      style.windowHeight = modern ? 1.45 : 1.3 + r(6) * 0.2;
      style.storey = 2.9 + r(7) * 0.2;
      style.solar = r(8) < 0.28;
      break;
    }
    case "tenement": {
      const brick = r(1) < 0.14;
      style.material = brick ? WALL.brick : WALL.plaster;
      style.wall = brick ? wallFrom(PALETTES.brick) : wallFrom(PALETTES.tenement);
      style.accent = brick ? shadeColor(style.wall, 1.15, 0xe8dcc4, 0.65) : shadeColor(style.wall, 1.1, 0xf6f0e2, 0.55);
      style.ornament = 1;
      style.trim = pick([TRIM.white, TRIM.white, TRIM.cream, TRIM.brown, TRIM.oak], r(2));
      style.window = WINDOW.tall;
      style.spacing = 2.7 + r(4) * 0.5;
      style.windowWidth = 0.95 + r(5) * 0.15;
      style.windowHeight = 1.75 + r(6) * 0.2;
      style.storey = 3.5 + r(7) * 0.3;
      style.balconies = false;
      if (building.shop || COMMERCIAL_KINDS.has(kind) || r(9) < 0.45) style.shopfront = true;
      break;
    }
    case "block": {
      const panel = height >= 11 && r(1) < 0.7;
      style.material = panel ? WALL.panel : WALL.plaster;
      style.wall = wallFrom(PALETTES.block);
      style.accent = pick(PALETTES.blockAccent, r(12));
      // 2: stairwell stripes, 3: bands under the windows, 4: coloured corners.
      style.ornament = 2 + Math.floor(r(13) * 3);
      style.window = r(3) < 0.5 ? WINDOW.wide : WINDOW.standard;
      style.spacing = 2.8 + r(4) * 0.5;
      style.windowWidth = style.window === WINDOW.wide ? 1.5 + r(5) * 0.3 : 1.15 + r(5) * 0.2;
      style.windowHeight = 1.4;
      style.storey = 2.8;
      break;
    }
    case "commercial": {
      const m = r(1);
      style.material = m < 0.25 ? WALL.metal : WALL.plaster;
      style.wall = style.material === WALL.metal ? wallFrom(PALETTES.metal) : wallFrom(PALETTES.commercial);
      style.trim = r(2) < 0.6 ? TRIM.aluminium : TRIM.anthracite;
      style.window = WINDOW.wide;
      style.spacing = 3.2 + r(4) * 0.6;
      style.windowWidth = 1.8 + r(5) * 0.6;
      style.windowHeight = 1.6;
      style.storey = 3.8;
      style.shopfront = Boolean(building.shop) || ["retail", "supermarket", "kiosk", "commercial"].includes(kind) || r(9) < 0.3;
      style.accent = r(12) < 0.4 ? pick(PALETTES.blockAccent, r(14)) : null;
      style.ornament = style.accent ? 4 : 0;
      break;
    }
    case "industrial": {
      const brick = r(1) < 0.28;
      style.material = brick ? WALL.brick : WALL.metal;
      style.wall = brick ? wallFrom(PALETTES.brick) : wallFrom(PALETTES.metal);
      style.trim = brick ? TRIM.anthracite : TRIM.aluminium;
      style.window = brick ? WINDOW.arched : WINDOW.ribbon;
      style.spacing = brick ? 4.2 : 1.6;
      style.windowWidth = brick ? 1.6 : 1.4;
      style.windowHeight = brick ? Math.min(2.6, height * 0.4) : 1.1;
      style.storey = Math.max(height, 3);
      style.windows = true;
      style.gate = true;
      style.balconies = false;
      break;
    }
    case "public": {
      const old = r(1) < 0.45;
      const brick = old && r(2) < 0.4;
      style.material = brick ? WALL.brick : WALL.plaster;
      style.wall = brick ? wallFrom(PALETTES.brick) : wallFrom(PALETTES.public);
      style.accent = shadeColor(style.wall, 1.12, 0xf6f0e2, 0.6);
      style.ornament = old ? 1 : 0;
      style.trim = old ? TRIM.white : TRIM.aluminium;
      style.window = old ? WINDOW.tall : WINDOW.wide;
      style.spacing = old ? 3.0 + r(4) * 0.4 : 3.2;
      style.windowWidth = old ? 1.2 : 2.0;
      style.windowHeight = old ? 1.9 : 1.6;
      style.storey = old ? 3.8 : 3.5;
      style.balconies = false;
      break;
    }
    case "church": {
      const brick = r(1) < 0.55;
      style.material = brick ? WALL.brick : WALL.plaster;
      style.wall = brick ? wallFrom(PALETTES.brick) : wallFrom(PALETTES.church);
      style.accent = shadeColor(style.wall, 1.1, 0xf0e6d0, 0.5);
      style.ornament = 1;
      style.trim = TRIM.brown;
      style.window = WINDOW.arched;
      style.spacing = 4.5;
      style.windowWidth = 1.4;
      style.windowHeight = Math.min(height * 0.5, 6.5);
      style.storey = Math.max(height, 3);
      style.roof = pick([0x5e4235, 0x4f5f4f, 0x7e3b2e, 0x3f4144], r(21));
      style.balconies = false;
      break;
    }
    case "farm": {
      const wood = r(1) < 0.45;
      style.material = wood ? WALL.wood : WALL.brick;
      style.wall = wood ? wallFrom(PALETTES.wood) : wallFrom(PALETTES.brick);
      style.trim = TRIM.brown;
      style.window = WINDOW.standard;
      style.windowWidth = 0.8;
      style.windowHeight = 0.8;
      style.spacing = 5;
      style.storey = Math.max(height, 3);
      style.balconies = false;
      break;
    }
    default: { // shed, garage, outbuilding
      const m = r(1);
      style.material = m < 0.25 ? WALL.brick : m < 0.4 ? WALL.wood : m < 0.5 ? WALL.metal : WALL.plaster;
      style.wall = style.material === WALL.brick ? wallFrom(PALETTES.brick)
        : style.material === WALL.wood ? wallFrom(PALETTES.wood)
          : style.material === WALL.metal ? wallFrom(PALETTES.metal) : wallFrom(PALETTES.shed);
      style.trim = pick([TRIM.white, TRIM.brown, TRIM.anthracite], r(2));
      style.window = WINDOW.standard;
      style.windowWidth = 0.8;
      style.windowHeight = 0.7;
      style.spacing = 4.5;
      style.storey = Math.max(height, 2.6);
      style.balconies = false;
      break;
    }
  }

  if (taggedMaterial in TAGGED_WALL) {
    style.material = TAGGED_WALL[taggedMaterial];
    if (style.material === WALL.brick && !building.colorTagged) style.wall = wallFrom(PALETTES.brick, 17);
    if (style.material === WALL.wood && !building.colorTagged) style.wall = wallFrom(PALETTES.wood, 17);
  }
  if (building.colorTagged) style.wall = building.color;
  if (building.shop && archetype !== "industrial") style.shopfront = true;
  style.accent ??= style.material === WALL.brick ? shadeColor(style.wall, 0.82) : shadeColor(style.wall, 1.08, 0xffffff, 0.3);

  // Roof covering and colour.
  const pitchedLikely = archetype === "house" || archetype === "farm" || archetype === "church" || archetype === "shed";
  style.roofCover = pitchedLikely ? (archetype === "shed" && r(31) < 0.35 ? ROOF.metal : r(31) < 0.12 ? ROOF.metal : ROOF.tiles)
    : r(31) < 0.55 ? ROOF.membrane : ROOF.gravel;
  if (taggedRoof in TAGGED_ROOF) style.roofCover = TAGGED_ROOF[taggedRoof];
  if (archetype !== "church") {
    style.roof = style.roofCover === ROOF.tiles ? jitter(pick(PALETTES.roofTiles, r(33)), id + 33, 0.6)
      : style.roofCover === ROOF.metal ? jitter(pick(PALETTES.roofMetal, r(33)), id + 33, 0.6)
        : jitter(pick(PALETTES.roofFlat, r(33)), id + 33, 0.6);
  }
  if (building.roofColorTagged) style.roof = building.roofColor;
  return style;
}

/**
 * Roof colour for the covering actually built: the style's own colour when it matches,
 * otherwise one from the palette of that covering (a flat roof on a house, a pitched hall roof).
 */
export function roofColorFor(style, cover, id) {
  if (cover === style.roofCover) return style.roof;
  const palette = cover === ROOF.tiles ? PALETTES.roofTiles : cover === ROOF.metal ? PALETTES.roofMetal : PALETTES.roofFlat;
  return jitter(pick(palette, unit(id * 0.7311 + 35)), id + 35, 0.6);
}

/** Linear RGB of a hex colour (the colour space vertex colours are stored in). */
export function linearColor(hex) {
  return new THREE.Color(hex);
}

/**
 * Gives a part of a building every attribute of the shared building material, so all parts
 * merge into one geometry: non-indexed, with `color`, `surface`, `accent`, `facade` and
 * `windowParams` (constant over the part unless the part already has them).
 */
export function asBuildingPart(geometry, { kind, color, sub = 0, accent = null, uv = true }) {
  const part = geometry.index ? geometry.toNonIndexed() : geometry;
  if (part !== geometry) geometry.dispose();
  const count = part.attributes.position.count;
  const fill = (name, size, values) => {
    if (part.attributes[name]) return;
    const array = new Float32Array(count * size);
    for (let index = 0; index < count; index++) array.set(values, index * size);
    part.setAttribute(name, new THREE.Float32BufferAttribute(array, size));
  };
  const rgb = linearColor(color);
  fill("color", 3, [rgb.r, rgb.g, rgb.b]);
  const accentRgb = linearColor(accent ?? color);
  fill("accent", 4, [accentRgb.r, accentRgb.g, accentRgb.b, 3]);
  fill("surface", 4, [kind, sub, 0, 0]);
  fill("facade", 4, [0, 0, 0, 0]);
  fill("windowParams", 4, [0, 0, 0, 0]);
  if (!part.attributes.uv || !uv) {
    // Planar metres for parts without their own UVs (texture-free kinds ignore them).
    const positions = part.attributes.position.array;
    const uvs = new Float32Array(count * 2);
    for (let index = 0; index < count; index++) {
      uvs[index * 2] = positions[index * 3] + positions[index * 3 + 2];
      uvs[index * 2 + 1] = positions[index * 3 + 1];
    }
    part.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  }
  if (!part.attributes.normal) part.computeVertexNormals();
  return part;
}

/** Attribute names of the building material, in the order every part carries them. */
export const BUILDING_ATTRIBUTES = ["position", "normal", "uv", "color", "accent", "surface", "facade", "windowParams"];

/** Drops attributes the building material does not use (so parts merge). */
export function trimBuildingPart(geometry) {
  for (const name of Object.keys(geometry.attributes)) {
    if (!BUILDING_ATTRIBUTES.includes(name)) geometry.deleteAttribute(name);
  }
  return geometry;
}

/**
 * Welds a merged non-indexed building geometry: vertices whose attributes are bit-for-bit
 * equal become one indexed vertex. Hashes the raw words of every attribute, so it is a
 * few milliseconds per tile instead of the seconds BufferGeometryUtils.mergeVertices takes.
 */
export function indexBuildingGeometry(geometry) {
  if (geometry.index) return geometry;
  const attributes = BUILDING_ATTRIBUTES.map((name) => geometry.attributes[name]).filter(Boolean);
  const count = geometry.attributes.position.count;
  const words = attributes.map((attribute) => new Uint32Array(attribute.array.buffer, attribute.array.byteOffset, attribute.array.length));
  const sizes = attributes.map((attribute) => attribute.itemSize);
  let size = 1;
  while (size < count * 2) size <<= 1;
  const table = new Int32Array(size).fill(-1);
  const remap = new Uint32Array(count);
  const firsts = [];
  const equal = (a, b) => {
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      const n = sizes[k];
      for (let j = 0; j < n; j++) if (w[a * n + j] !== w[b * n + j]) return false;
    }
    return true;
  };
  for (let vertex = 0; vertex < count; vertex++) {
    let hash = 2166136261;
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      const n = sizes[k];
      for (let j = 0; j < n; j++) hash = Math.imul(hash ^ w[vertex * n + j], 16777619);
    }
    let slot = (hash >>> 0) & (size - 1);
    for (;;) {
      const found = table[slot];
      if (found < 0) {
        table[slot] = firsts.length;
        remap[vertex] = firsts.length;
        firsts.push(vertex);
        break;
      }
      if (equal(firsts[found], vertex)) {
        remap[vertex] = found;
        break;
      }
      slot = (slot + 1) & (size - 1);
    }
  }
  const indexed = new THREE.BufferGeometry();
  for (const name of Object.keys(geometry.attributes)) {
    const source = geometry.attributes[name];
    const n = source.itemSize;
    const array = new source.array.constructor(firsts.length * n);
    for (let i = 0; i < firsts.length; i++) {
      for (let j = 0; j < n; j++) array[i * n + j] = source.array[firsts[i] * n + j];
    }
    indexed.setAttribute(name, new THREE.BufferAttribute(array, n, source.normalized));
  }
  indexed.setIndex(new THREE.BufferAttribute(firsts.length > 65535 ? remap : new Uint16Array(remap), 1));
  geometry.dispose();
  return indexed;
}
