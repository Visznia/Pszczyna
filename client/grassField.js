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
 * Dense, GPU-instanced grass in a disc around the car. Tufts are generated per 8 m cell
 * (deterministically, so cells look the same when revisited) where `world.isGrassAt` allows,
 * and the instance buffer is rebuilt only when the car enters another cell.
 */
export function createGrassField(scene, world, { radius = 44, density = 70 } = {}) {
  const cellRadius = Math.ceil(radius / CELL);
  const maxCells = (cellRadius * 2 + 1) ** 2;
  let tuftsPerCell = density;
  const capacity = maxCells * 110;
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide });
  material.userData.shader = "grassBlades";
  const mesh = new THREE.InstancedMesh(createTuftGeometry(), material, capacity);
  mesh.count = 0;
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(mesh);
  sharedUniforms.uGrassRadius.value = radius;

  const cells = new Map();
  const dummy = new THREE.Object3D();
  let centerKey = null;

  function buildCell(cellX, cellZ) {
    const minX = cellX * CELL;
    const minZ = cellZ * CELL;
    const areas = world.featuresNear(world.mapAreas ?? [], { minX, maxX: minX + CELL, minZ, maxZ: minZ + CELL });
    const matrices = [];
    for (let index = 0; index < tuftsPerCell; index++) {
      const x = minX + hash(cellX * 131 + index, cellZ, 11) * CELL;
      const z = minZ + hash(cellX, cellZ * 137 + index, 13) * CELL;
      if (!world.isGrassAt(x, z, areas)) continue;
      const scale = 0.7 + hash(index, cellX + cellZ, 17) * 0.8;
      dummy.position.set(x, 0, z);
      dummy.rotation.set(0, hash(index, cellX - cellZ, 19) * Math.PI * 2, 0);
      dummy.scale.set(scale, scale * (0.8 + hash(index, cellZ, 23) * 0.5), scale);
      dummy.updateMatrix();
      matrices.push(...dummy.matrix.elements);
    }
    return new Float32Array(matrices);
  }

  function rebuild(centerX, centerZ) {
    const keep = new Set();
    let offset = 0;
    const array = mesh.instanceMatrix.array;
    for (let dz = -cellRadius; dz <= cellRadius; dz++) {
      for (let dx = -cellRadius; dx <= cellRadius; dx++) {
        if ((dx * dx + dz * dz) * CELL * CELL > (radius + CELL) ** 2) continue;
        const key = `${centerX + dx}:${centerZ + dz}`;
        keep.add(key);
        if (!cells.has(key)) cells.set(key, buildCell(centerX + dx, centerZ + dz));
        const matrices = cells.get(key);
        if (offset + matrices.length > array.length) continue;
        array.set(matrices, offset);
        offset += matrices.length;
      }
    }
    for (const key of cells.keys()) if (!keep.has(key)) cells.delete(key);
    mesh.count = offset / 16;
    mesh.instanceMatrix.clearUpdateRanges();
    mesh.instanceMatrix.addUpdateRange(0, offset);
    mesh.instanceMatrix.needsUpdate = true;
  }

  return {
    mesh,
    setDensity(value) {
      if (value === tuftsPerCell) return;
      tuftsPerCell = Math.min(110, Math.max(0, Math.round(value)));
      cells.clear();
      centerKey = null;
      mesh.visible = tuftsPerCell > 0;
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
