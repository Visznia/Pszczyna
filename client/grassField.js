import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { sharedUniforms } from "./materialShaders.js";

const CELL = 8;

function hash(x, z, salt) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(z | 0, 668265263) ^ Math.imul(salt, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** One tuft: five bent blades, dark at the root and lighter at the tips (vertex colours). */
function createTuftGeometry() {
  const blades = [];
  for (let blade = 0; blade < 5; blade++) {
    const angle = (blade / 5) * Math.PI + hash(blade, 1, 3) * 0.4;
    const height = 0.18 + hash(blade, 2, 3) * 0.14;
    const lean = 0.05 + hash(blade, 3, 3) * 0.08;
    const geometry = new THREE.BufferGeometry();
    const width = 0.035;
    const positions = new Float32Array([
      -width, 0, 0, width, 0, 0, -width * 0.6, height * 0.55, lean * 0.4,
      width, 0, 0, width * 0.6, height * 0.55, lean * 0.4, -width * 0.6, height * 0.55, lean * 0.4,
      -width * 0.6, height * 0.55, lean * 0.4, width * 0.6, height * 0.55, lean * 0.4, 0, height, lean,
    ]);
    const colors = [];
    for (let index = 0; index < positions.length; index += 3) {
      const t = positions[index + 1] / height;
      colors.push(0.1 + t * 0.12, 0.16 + t * 0.16, 0.05 + t * 0.06);
    }
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geometry.rotateY(angle);
    geometry.translate((hash(blade, 4, 3) - 0.5) * 0.12, 0, (hash(blade, 5, 3) - 0.5) * 0.12);
    blades.push(geometry);
  }
  const merged = mergeGeometries(blades, false);
  merged.computeVertexNormals();
  // Blades lit as if facing up, so both sides shade like the lawn underneath.
  const normals = merged.attributes.normal;
  for (let index = 0; index < normals.count; index++) normals.setXYZ(index, 0, 1, 0);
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

// Poppy, chamomile, cornflower, buttercup, clover.
const FLOWER_COLORS = [0xc8231a, 0xf2f0e6, 0x3d5cd6, 0xf0cc2a, 0xb06ab0].map((hex) => new THREE.Color(hex));
// Mown lawn keeps the vertex colours; wild grass is paler and yellower, more so when taller.
const MOWN_TINT = new THREE.Color(1, 1, 1);
const WILD_TINT = new THREE.Color(1.25, 1.18, 0.82);

/**
 * Dense, GPU-instanced grass in a disc around the car. Tufts are generated per 8 m cell
 * (deterministically, so cells look the same when revisited) where `world.isGrassAt` allows,
 * and the instance buffer is rebuilt only when the car enters another cell.
 */
export function createGrassField(scene, world, { radius = 44, density = 70 } = {}) {
  const cellRadius = Math.ceil(radius / CELL);
  const maxCells = (cellRadius * 2 + 1) ** 2;
  let tuftsPerCell = density;
  // Wild grass grows up to 1.8× denser than the lawn.
  const capacity = maxCells * 200;
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide });
  material.userData.shader = "grassBlades";
  const mesh = new THREE.InstancedMesh(createTuftGeometry(), material, capacity);
  mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3).fill(1), 3);
  mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  mesh.count = 0;
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(mesh);
  const flowerCapacity = maxCells * 40;
  const flowerMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, side: THREE.DoubleSide });
  flowerMaterial.userData.shader = "flowers";
  const flowers = new THREE.InstancedMesh(createFlowerGeometry(), flowerMaterial, flowerCapacity);
  flowers.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(flowerCapacity * 3).fill(1), 3);
  flowers.count = 0;
  flowers.frustumCulled = false;
  flowers.castShadow = false;
  flowers.receiveShadow = true;
  flowers.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  flowers.instanceColor.setUsage(THREE.DynamicDrawUsage);
  scene.add(flowers);
  sharedUniforms.uGrassRadius.value = radius;

  const cells = new Map();
  const dummy = new THREE.Object3D();
  let centerKey = null;

  function buildCell(cellX, cellZ) {
    const minX = cellX * CELL;
    const minZ = cellZ * CELL;
    const areas = world.featuresNear(world.mapAreas ?? [], { minX, maxX: minX + CELL, minZ, maxZ: minZ + CELL });
    const matrices = [];
    const colors = [];
    const flowerMatrices = [];
    const flowerColors = [];
    const tint = new THREE.Color();
    const attempts = Math.round(tuftsPerCell * 1.8);
    for (let index = 0; index < attempts; index++) {
      const x = minX + hash(cellX * 131 + index, cellZ, 11) * CELL;
      const z = minZ + hash(cellX, cellZ * 137 + index, 13) * CELL;
      const wild = world.grassAt(x, z, areas);
      if (wild < 0 || (index >= tuftsPerCell && hash(index, cellX ^ cellZ, 53) > wild)) continue;
      const scale = 0.7 + hash(index, cellX + cellZ, 17) * 0.8;
      const tall = 1 + wild * (1.2 + hash(index, cellX, 29) * 1.2);
      const ground = world.heightAt?.(x, z) ?? 0;
      dummy.position.set(x, ground, z);
      dummy.rotation.set(0, hash(index, cellX - cellZ, 19) * Math.PI * 2, 0);
      dummy.scale.set(scale * (1 + wild * 0.4), scale * (0.8 + hash(index, cellZ, 23) * 0.5) * tall, scale * (1 + wild * 0.4));
      dummy.updateMatrix();
      matrices.push(...dummy.matrix.elements);
      tint.copy(MOWN_TINT).lerp(WILD_TINT, wild * (0.4 + hash(index, cellZ, 31) * 0.6));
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

  function rebuild(centerX, centerZ) {
    const keep = new Set();
    let offset = 0;
    let flowerOffset = 0;
    const array = mesh.instanceMatrix.array;
    const colorArray = mesh.instanceColor.array;
    const flowerArray = flowers.instanceMatrix.array;
    const flowerColorArray = flowers.instanceColor.array;
    for (let dz = -cellRadius; dz <= cellRadius; dz++) {
      for (let dx = -cellRadius; dx <= cellRadius; dx++) {
        if ((dx * dx + dz * dz) * CELL * CELL > (radius + CELL) ** 2) continue;
        const key = `${centerX + dx}:${centerZ + dz}`;
        keep.add(key);
        if (!cells.has(key)) cells.set(key, buildCell(centerX + dx, centerZ + dz));
        const cell = cells.get(key);
        if (offset + cell.matrices.length <= array.length) {
          array.set(cell.matrices, offset);
          colorArray.set(cell.colors, (offset / 16) * 3);
          offset += cell.matrices.length;
        }
        if (flowerOffset + cell.flowerMatrices.length <= flowerArray.length) {
          flowerArray.set(cell.flowerMatrices, flowerOffset);
          flowerColorArray.set(cell.flowerColors, (flowerOffset / 16) * 3);
          flowerOffset += cell.flowerMatrices.length;
        }
      }
    }
    for (const key of cells.keys()) if (!keep.has(key)) cells.delete(key);
    mesh.count = offset / 16;
    mesh.instanceMatrix.clearUpdateRanges();
    mesh.instanceMatrix.addUpdateRange(0, offset);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor.clearUpdateRanges();
    mesh.instanceColor.addUpdateRange(0, (offset / 16) * 3);
    mesh.instanceColor.needsUpdate = true;
    flowers.count = flowerOffset / 16;
    for (const attribute of [flowers.instanceMatrix, flowers.instanceColor]) {
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, attribute === flowers.instanceMatrix ? flowerOffset : (flowerOffset / 16) * 3);
      attribute.needsUpdate = true;
    }
  }

  return {
    mesh,
    flowers,
    setDensity(value) {
      if (value === tuftsPerCell) return;
      tuftsPerCell = Math.min(110, Math.max(0, Math.round(value)));
      cells.clear();
      centerKey = null;
      mesh.visible = tuftsPerCell > 0;
      flowers.visible = mesh.visible;
    },
    update(position) {
      sharedUniforms.uGrassCenter.value.copy(position);
      if (!mesh.visible) return;
      const cellX = Math.floor(position.x / CELL);
      const cellZ = Math.floor(position.z / CELL);
      const key = `${cellX}:${cellZ}`;
      if (key === centerKey) return;
      centerKey = key;
      rebuild(cellX, cellZ);
    },
  };
}
