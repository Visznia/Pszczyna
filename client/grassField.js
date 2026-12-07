import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { applyMaterialShader, sharedUniforms } from "./materialShaders.js";
import { tunable } from "./tuning.js";

const CELL = 8;

/** Derived from GRASS (THREE.Color). */
let FLOWER_COLORS = [];
let WILD_TINT = null;

/** game.json "grass": GPU grass tufts and flowers around the focus. */
const GRASS = tunable("grass", {
  /** Radius (m) of the grass around the focus. */
  radius: 50,
  // Main-thread time (ms) per frame for generating new cells; the rest waits for later frames.
  buildBudgetMs: 1.5,
  // Cells are generated this far beyond the radius (in 8 m cells), so they are ready before they show.
  prefetchCells: 1.5,
  // Poppy, chamomile, cornflower, buttercup, clover.
  flowerColors: ["#c8231a", "#f2f0e6", "#3d5cd6", "#f0cc2a", "#b06ab0"],
  // Wild grass is paler and yellower than the mown lawn, more so when taller (RGB multiplier).
  wildTint: [1.22, 1.12, 0.8],
}, (grass) => {
  FLOWER_COLORS = grass.flowerColors.map((color) => new THREE.Color(color));
  WILD_TINT = new THREE.Color(...grass.wildTint);
});

function hash(x, z, salt) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(z | 0, 668265263) ^ Math.imul(salt, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/**
 * One tuft: six curved, tapering blades (two segments and a tip each). Vertex colours are
 * brightness multipliers (dark root, light tip, a little hue per blade); the green itself is
 * the instance colour, taken from the lawn texture under the tuft.
 */
function createTuftGeometry() {
  const blades = [];
  const BLADES = 6;
  for (let blade = 0; blade < BLADES; blade++) {
    const angle = (blade / BLADES) * Math.PI + hash(blade, 1, 3) * 0.5;
    const height = 0.17 + hash(blade, 2, 3) * 0.16;
    const lean = 0.05 + hash(blade, 3, 3) * 0.1;
    const width = 0.026 + hash(blade, 6, 3) * 0.014;
    // Rows: (height fraction, half width fraction); the blade bends out quadratically.
    const rows = [[0, 1], [0.45, 0.82], [0.8, 0.5]];
    const positions = [];
    const colors = [];
    const hue = hash(blade, 7, 3);
    const tint = [0.95 + hue * 0.12, 1, 0.9 + (1 - hue) * 0.14];
    const shade = (t) => 0.5 + t * 0.78;
    for (const [t, w] of rows) {
      const y = height * t;
      const z = lean * t * t;
      for (const side of [-1, 1]) {
        positions.push(side * width * w, y, z);
        colors.push(tint[0] * shade(t), tint[1] * shade(t), tint[2] * shade(t));
      }
    }
    positions.push(0, height, lean);
    colors.push(tint[0] * shade(1), tint[1] * shade(1), tint[2] * shade(1));
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    // Quads between the rows, then the tip.
    geometry.setIndex([0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4, 4, 5, 6]);
    geometry.rotateY(angle);
    geometry.translate((hash(blade, 4, 3) - 0.5) * 0.14, 0, (hash(blade, 5, 3) - 0.5) * 0.14);
    blades.push(geometry);
  }
  const merged = mergeGeometries(blades, false);
  // Blades lit as if facing up, so both sides shade like the lawn underneath.
  const normals = new Float32Array(merged.attributes.position.count * 3);
  for (let index = 0; index < normals.length; index += 3) normals[index + 1] = 1;
  merged.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  return merged;
}

/**
 * A meadow flower: thin green stem and a small head (crossed and flat quads). The head is
 * white in vertex colours and takes the instance colour; the stem keeps its own (flowers shader).
 */
function createFlowerGeometry() {
  const parts = [];
  const quad = (width, height, y, color) => {
    const geometry = new THREE.PlaneGeometry(width, height).translate(0, y + height / 2, 0);
    const colors = new Float32Array(geometry.attributes.position.count * 3);
    for (let i = 0; i < colors.length; i += 3) colors.set(color, i);
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.deleteAttribute("uv");
    return geometry;
  };
  const stemColor = [0.12, 0.22, 0.07];
  const white = [1, 1, 1];
  for (const angle of [0, Math.PI / 2]) {
    parts.push(quad(0.012, 0.36, 0, stemColor).rotateY(angle));
    parts.push(quad(0.075, 0.06, 0.34, white).rotateY(angle));
  }
  parts.push(quad(0.08, 0.08, -0.04, white).rotateX(-Math.PI / 2).translate(0, 0.4, 0.04));
  const merged = mergeGeometries(parts, false);
  merged.computeVertexNormals();
  const normals = merged.attributes.normal;
  for (let index = 0; index < normals.count; index++) normals.setXYZ(index, 0, 1, 0);
  return merged;
}



/**
 * Average linear colour of the lawn albedo texture, so tufts have the colour of the ground they
 * grow from. Falls back to a mid green when the texture cannot be read.
 */
function lawnAverage(texture) {
  const fallback = new THREE.Color(0.11, 0.2, 0.05);
  const image = texture?.image;
  if (!image?.getContext) return fallback;
  const { data } = image.getContext("2d").getImageData(0, 0, image.width, image.height);
  const sum = [0, 0, 0];
  let count = 0;
  const color = new THREE.Color();
  for (let index = 0; index < data.length; index += 4 * 7) {
    color.setRGB(data[index] / 255, data[index + 1] / 255, data[index + 2] / 255, THREE.SRGBColorSpace);
    sum[0] += color.r;
    sum[1] += color.g;
    sum[2] += color.b;
    count++;
  }
  return count ? new THREE.Color(sum[0] / count, sum[1] / count, sum[2] / count) : fallback;
}

/**
 * Dense, GPU-instanced grass in a disc around the car. Tufts are generated per 8 m cell
 * (deterministically, so cells look the same when revisited) where `world.grassAt` allows,
 * nearest cells first and within a small time budget per frame, so driving never stalls on
 * new cells. Each tuft takes the colour of the lawn under it (texture × land-use tint); the
 * shader adds the ground's dry/lush patches, thins the tufts out towards the edge of the disc
 * and sways them in rolling gusts.
 */
export function createGrassField(scene, world, { radius = GRASS.radius, density = 70 } = {}) {
  const PREFETCH = CELL * GRASS.prefetchCells;
  const BUILD_BUDGET_MS = GRASS.buildBudgetMs;
  const cellRadius = Math.ceil((radius + PREFETCH) / CELL);
  const maxCells = (cellRadius * 2 + 1) ** 2;
  let tuftsPerCell = density;
  // Wild grass grows up to 1.8× denser than the lawn.
  const capacity = Math.ceil(Math.PI * ((radius + CELL) / CELL) ** 2 * 200);
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, side: THREE.DoubleSide });
  material.userData.shader = "grassBlades";
  applyMaterialShader(material);
  const mesh = new THREE.InstancedMesh(createTuftGeometry(), material, capacity);
  mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3).fill(1), 3);
  mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  mesh.count = 0;
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.name = "grassTufts";
  mesh.userData.noAO = true;
  scene.add(mesh);
  const flowerCapacity = Math.ceil(capacity / 5);
  const flowerMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, side: THREE.DoubleSide });
  flowerMaterial.userData.shader = "flowers";
  applyMaterialShader(flowerMaterial);
  const flowers = new THREE.InstancedMesh(createFlowerGeometry(), flowerMaterial, flowerCapacity);
  flowers.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(flowerCapacity * 3).fill(1), 3);
  flowers.count = 0;
  flowers.frustumCulled = false;
  flowers.castShadow = false;
  flowers.receiveShadow = true;
  flowers.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  flowers.instanceColor.setUsage(THREE.DynamicDrawUsage);
  flowers.name = "grassFlowers";
  flowers.userData.noAO = true;
  scene.add(flowers);
  sharedUniforms.uGrassRadius.value = radius;

  const lawn = lawnAverage(world.textures?.lawn);
  const tintCache = new Map();
  const lawnColor = (kind) => {
    if (!tintCache.has(kind)) tintCache.set(kind, new THREE.Color(world.lawnTint?.(kind) ?? 0xf0f0e2).multiply(lawn));
    return tintCache.get(kind);
  };

  const cells = new Map();
  const dummy = new THREE.Object3D();
  let centerX = null;
  let centerZ = null;
  let dirty = false;

  function buildCell(cellX, cellZ) {
    const minX = cellX * CELL;
    const minZ = cellZ * CELL;
    const areas = world.featuresNear(world.mapAreas ?? [], { minX, maxX: minX + CELL, minZ, maxZ: minZ + CELL });
    const matrices = [];
    const colors = [];
    const flowerMatrices = [];
    const flowerColors = [];
    const tint = new THREE.Color();
    const info = { kind: null, mown: false };
    const attempts = Math.round(tuftsPerCell * 1.8);
    for (let index = 0; index < attempts; index++) {
      const x = minX + hash(cellX * 131 + index, cellZ, 11) * CELL;
      const z = minZ + hash(cellX, cellZ * 137 + index, 13) * CELL;
      const wild = world.grassAt(x, z, areas, info);
      if (wild < 0 || (index >= tuftsPerCell && hash(index, cellX ^ cellZ, 53) > wild)) continue;
      const scale = 0.7 + hash(index, cellX + cellZ, 17) * 0.8;
      // A mown garden lawn is short and even.
      const tall = info.mown ? 0.5 + hash(index, cellX, 29) * 0.15 : 1 + wild * (1.2 + hash(index, cellX, 29) * 1.2);
      const ground = world.groundHeight?.(x, z) ?? world.heightAt?.(x, z) ?? 0;
      dummy.position.set(x, ground, z);
      dummy.rotation.set(0, hash(index, cellX - cellZ, 19) * Math.PI * 2, 0);
      dummy.scale.set(scale * (1 + wild * 0.4), scale * (0.8 + hash(index, cellZ, 23) * 0.5) * tall, scale * (1 + wild * 0.4));
      dummy.updateMatrix();
      matrices.push(...dummy.matrix.elements);
      tint.copy(lawnColor(info.kind))
        .multiply(_white.copy(_one).lerp(WILD_TINT, wild * (0.4 + hash(index, cellZ, 31) * 0.6)))
        .multiplyScalar(0.88 + hash(index, cellX * 3 + cellZ, 59) * 0.24);
      colors.push(tint.r, tint.g, tint.b);
      // Flowers in wild grass, in drifts of one kind (picked by a coarse cell noise).
      if (wild > 0.5 && hash(index, cellX * 7 + cellZ, 37) < (wild - 0.5) * 0.55) {
        const drift = Math.floor(x / 23) * 13 + Math.floor(z / 19) * 7;
        const kind = hash(drift, index % 3, 41) < 0.7 ? Math.floor(hash(drift, 1, 43) * FLOWER_COLORS.length) : index % FLOWER_COLORS.length;
        const flowerScale = 0.75 + hash(index, cellX, 47) * 0.6;
        dummy.position.set(x + 0.05, ground, z - 0.04);
        dummy.scale.set(flowerScale, flowerScale * (0.8 + wild * 0.5), flowerScale);
        dummy.updateMatrix();
        flowerMatrices.push(...dummy.matrix.elements);
        const color = FLOWER_COLORS[kind];
        flowerColors.push(color.r, color.g, color.b);
      }
    }
    return {
      matrices: new Float32Array(matrices),
      colors: new Float32Array(colors),
      flowerMatrices: new Float32Array(flowerMatrices),
      flowerColors: new Float32Array(flowerColors),
    };
  }

  /** Cells around the centre within `reach` metres, nearest first. */
  function cellsAround(reach) {
    const list = [];
    for (let dz = -cellRadius; dz <= cellRadius; dz++) {
      for (let dx = -cellRadius; dx <= cellRadius; dx++) {
        const distance = Math.max(0, Math.hypot(dx, dz) - 0.71) * CELL;
        if (distance > reach) continue;
        list.push({ x: centerX + dx, z: centerZ + dz, distance });
      }
    }
    return list.sort((a, b) => a.distance - b.distance);
  }

  /** Drops cells over areas whose grass changed (garden zones of a tile that came or went). */
  function regrowChanged() {
    const changes = world.grassChanges;
    if (!changes?.length) return;
    world.grassChanges = [];
    for (const key of [...cells.keys()]) {
      const [x, z] = key.split(":").map(Number);
      const minX = x * CELL;
      const minZ = z * CELL;
      if (changes.some((box) => box.maxX >= minX && box.minX <= minX + CELL && box.maxZ >= minZ && box.minZ <= minZ + CELL)) {
        cells.delete(key);
        dirty = true;
      }
    }
  }

  /** Generates missing cells, nearest first, until the time budget is used up. */
  function generate(budget) {
    const started = performance.now();
    for (const cell of cellsAround(radius + PREFETCH)) {
      const key = `${cell.x}:${cell.z}`;
      if (cells.has(key)) continue;
      if (performance.now() - started > budget) return false;
      cells.set(key, buildCell(cell.x, cell.z));
      if (cell.distance < radius) dirty = true;
    }
    return true;
  }

  function rebuild() {
    dirty = false;
    let offset = 0;
    let flowerOffset = 0;
    const array = mesh.instanceMatrix.array;
    const colorArray = mesh.instanceColor.array;
    const flowerArray = flowers.instanceMatrix.array;
    const flowerColorArray = flowers.instanceColor.array;
    const keep = new Set();
    for (const cell of cellsAround(radius + PREFETCH * 2)) keep.add(`${cell.x}:${cell.z}`);
    for (const key of cells.keys()) if (!keep.has(key)) cells.delete(key);
    for (const { x, z } of cellsAround(radius)) {
      const entry = cells.get(`${x}:${z}`);
      if (!entry) continue;
      if (offset + entry.matrices.length <= array.length) {
        array.set(entry.matrices, offset);
        colorArray.set(entry.colors, (offset / 16) * 3);
        offset += entry.matrices.length;
      }
      if (flowerOffset + entry.flowerMatrices.length <= flowerArray.length) {
        flowerArray.set(entry.flowerMatrices, flowerOffset);
        flowerColorArray.set(entry.flowerColors, (flowerOffset / 16) * 3);
        flowerOffset += entry.flowerMatrices.length;
      }
    }
    mesh.count = offset / 16;
    flowers.count = flowerOffset / 16;
    for (const [target, used] of [[mesh, offset], [flowers, flowerOffset]]) {
      target.instanceMatrix.clearUpdateRanges();
      target.instanceMatrix.addUpdateRange(0, used);
      target.instanceMatrix.needsUpdate = true;
      target.instanceColor.clearUpdateRanges();
      target.instanceColor.addUpdateRange(0, (used / 16) * 3);
      target.instanceColor.needsUpdate = true;
    }
  }

  return {
    mesh,
    flowers,
    setDensity(value) {
      const next = Math.min(110, Math.max(0, Math.round(value)));
      if (next === tuftsPerCell && cells.size) return;
      tuftsPerCell = next;
      cells.clear();
      centerX = null;
      mesh.visible = tuftsPerCell > 0;
      flowers.visible = mesh.visible;
    },
    update(position) {
      sharedUniforms.uGrassCenter.value.copy(position);
      if (!mesh.visible) return;
      const cellX = Math.floor(position.x / CELL);
      const cellZ = Math.floor(position.z / CELL);
      const first = centerX === null;
      if (cellX !== centerX || cellZ !== centerZ) {
        centerX = cellX;
        centerZ = cellZ;
        dirty = true;
      }
      // The very first fill is done at once (behind the loading screen); after a jump (spawn
      // picker, reset) the cells around the car get a larger budget than when driving.
      regrowChanged();
      const urgent = !cells.has(`${cellX}:${cellZ}`);
      generate(first ? Infinity : urgent ? BUILD_BUDGET_MS * 8 : BUILD_BUDGET_MS);
      if (dirty) rebuild();
    },
  };
}

const _white = new THREE.Color();
const _one = new THREE.Color(1, 1, 1);
