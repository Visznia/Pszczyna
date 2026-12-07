import * as THREE from "three";
import { applyMaterialShader, sharedUniforms } from "./materialShaders.js";
import { impostorBounds, loadModelParts, TREE_SPECIES_URLS } from "./world.js";
import { IMPOSTOR_FRAMES } from "./treeImpostors.js";
import { tunable } from "./tuning.js";

/** Layer seen only by the sun's shadow camera: near trees drawn just into the shadow map. */
export const SHADOW_ONLY_LAYER = 3;
const SPECIES = Object.keys(TREE_SPECIES_URLS);
/** game.json "foliage": near tree lists and tree shadow casters. */
const FOLIAGE = tunable("foliage", {
  // Near tree lists are rebuilt after the camera or the shadow focus moves this far (m).
  rebuildStep: 4,
  // Shadow casters are looked for this far around the focus (longer shadows are faint anyway).
  shadowSearch: 160,
  // Shadow casters are re-picked at least this often (s), as the sun moves.
  shadowRefresh: 2,
});

/**
 * Tree LOD for the whole loaded world. Tiles only ship instance batches (positions, scale,
 * yaw and tint per tree and species); this system draws them in a handful of draw calls:
 *
 * - near trees (up to the LOD fade) as the swaying GLB models, culled per instance against
 *   the view frustum every frame and written into one instanced mesh per model part;
 * - every tree as a lit impostor card in one instanced mesh per species (cards inside the
 *   GLB range collapse in the vertex shader);
 * - trees around the shadow focus into the shadow map only (their own layer), with the same
 *   wind sway as the visible models, so only trees that can cast into the shadowed square
 *   are drawn there.
 *
 * GLB and card overlap between `uLodFadeStart` and `uLodFadeEnd`, where both dither.
 */
export async function createTreeSystem({ scene, world, shadowLight }) {
  const species = {};
  for (const name of SPECIES) {
    const parts = await loadModelParts(TREE_SPECIES_URLS[name]);
    const bounds = impostorBounds(parts);
    // Card: the same size the impostor baker rendered the frames with.
    const cardGeometry = new THREE.PlaneGeometry(bounds.width, bounds.height).translate(0, bounds.centerY, 0);
    const cardMaterial = new THREE.MeshStandardMaterial({
      map: world.textures[`impostor-${name}`],
      alphaTest: 0.5,
      roughness: 0.85,
      metalness: 0,
    });
    cardMaterial.userData.shader = "treeImpostor";
    cardMaterial.userData.normalAtlas = world.textures[`impostor-normal-${name}`];
    cardMaterial.userData.shaderParams = {
      frames: IMPOSTOR_FRAMES,
      deciduous: name === "oak",
      cardRadius: Math.round(Math.hypot(bounds.width / 2, bounds.height) * 100) / 100,
    };
    applyMaterialShader(cardMaterial);
    const cards = new THREE.InstancedMesh(cardGeometry, cardMaterial, 1);
    cards.count = 0;
    cards.frustumCulled = false;
    cards.castShadow = false;
    cards.receiveShadow = false;
    cards.name = `treeCards:${name}`;
    scene.add(cards);

    const depthMaterial = new THREE.MeshDepthMaterial();
    depthMaterial.userData.shader = "treeWindDepth";
    applyMaterialShader(depthMaterial);
    const models = [];
    const shadows = [];
    // All parts of a model share one instance buffer (uploaded once for all of them).
    const near = makeInstanceBuffers(64);
    const shadow = makeInstanceBuffers(64);
    for (const part of parts) {
      applyMaterialShader(part.material);
      const model = new THREE.InstancedMesh(part.geometry, part.material, 1);
      model.instanceMatrix = near.matrices;
      model.instanceColor = near.colors;
      model.count = 0;
      model.frustumCulled = false;
      model.castShadow = false;
      model.receiveShadow = false;
      model.name = `treeModel:${name}`;
      scene.add(model);
      models.push(model);
      const caster = new THREE.InstancedMesh(part.geometry, part.material, 1);
      caster.instanceMatrix = shadow.matrices;
      caster.count = 0;
      caster.frustumCulled = false;
      caster.castShadow = true;
      caster.customDepthMaterial = depthMaterial;
      caster.layers.set(SHADOW_ONLY_LAYER);
      caster.name = `treeShadow:${name}`;
      scene.add(caster);
      shadows.push(caster);
    }
    species[name] = {
      bounds,
      // Bounding radius of a unit-scale tree around its root (crown reaches up and out).
      radius: Math.hypot(bounds.width / 2, bounds.height),
      cards,
      cardBuffers: makeInstanceBuffers(256),
      models,
      near,
      shadow,
      shadows,
      // Near candidates: copies of matrices/colours and culling spheres (x, y, z, r).
      candidates: { matrices: new Float32Array(0), colors: new Float32Array(0), spheres: new Float32Array(0), count: 0 },
    };
    cards.instanceMatrix = species[name].cardBuffers.matrices;
    cards.instanceColor = species[name].cardBuffers.colors;
  }
  shadowLight?.shadow.camera.layers.enable(SHADOW_ONLY_LAYER);

  const batches = new Set();
  let density = 1;
  let castShadows = true;
  let cardsDirty = true;
  let nearDirty = true;
  let shadowAge = 0;
  const lastCamera = new THREE.Vector3(Infinity, 0, 0);
  const lastFocus = new THREE.Vector3(Infinity, 0, 0);
  const frustum = new THREE.Frustum();
  const projection = new THREE.Matrix4();

  function makeInstanceBuffers(capacity) {
    const matrices = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 16), 16);
    const colors = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3).fill(1), 3);
    matrices.setUsage(THREE.DynamicDrawUsage);
    colors.setUsage(THREE.DynamicDrawUsage);
    return { matrices, colors };
  }

  /** Grows a buffer pair (new attributes on its meshes) to hold `count` instances. */
  function reserve(buffers, count, meshes, withColors = true) {
    if (buffers.matrices.count >= count) return;
    const grown = makeInstanceBuffers(Math.ceil(count * 1.5));
    buffers.matrices = grown.matrices;
    buffers.colors = grown.colors;
    for (const mesh of meshes) {
      mesh.instanceMatrix = buffers.matrices;
      if (withColors) mesh.instanceColor = buffers.colors;
    }
  }

  function upload(buffers, count, withColors = true) {
    buffers.matrices.clearUpdateRanges();
    buffers.matrices.addUpdateRange(0, count * 16);
    buffers.matrices.needsUpdate = true;
    if (withColors) {
      buffers.colors.clearUpdateRanges();
      buffers.colors.addUpdateRange(0, count * 3);
      buffers.colors.needsUpdate = true;
    }
  }

  /** Instances of a batch that the tree density keeps (batches are sorted by priority). */
  const used = (batch) => Math.floor(batch.count * density);

  function rebuildCards() {
    cardsDirty = false;
    for (const name of SPECIES) {
      const entry = species[name];
      let total = 0;
      for (const batch of batches) if (batch.species === name) total += used(batch);
      reserve(entry.cardBuffers, total, [entry.cards]);
      let offset = 0;
      for (const batch of batches) {
        if (batch.species !== name) continue;
        const count = used(batch);
        entry.cardBuffers.matrices.array.set(batch.matrices.subarray(0, count * 16), offset * 16);
        entry.cardBuffers.colors.array.set(batch.colors.subarray(0, count * 3), offset * 3);
        offset += count;
      }
      entry.cards.count = offset;
      upload(entry.cardBuffers, offset);
    }
  }

  /** Near candidates (GLB range) around the camera and shadow casters around the focus. */
  function rebuildNear(cameraPosition, focus) {
    nearDirty = false;
    shadowAge = 0;
    lastCamera.copy(cameraPosition);
    lastFocus.copy(focus);
    const fadeEnd = sharedUniforms.uLodFadeEnd.value;
    // The shadow camera's box (as the renderer will place it this frame).
    let shadowPlanes = null;
    if (castShadows && shadowLight) {
      shadowLight.updateMatrixWorld();
      shadowLight.target.updateMatrixWorld();
      shadowLight.shadow.updateMatrices(shadowLight);
      shadowPlanes = shadowLight.shadow.getFrustum().planes;
    }
    for (const name of SPECIES) {
      const entry = species[name];
      const reach = fadeEnd + entry.radius * 2.6 + FOLIAGE.rebuildStep;
      const shadowReach = FOLIAGE.shadowSearch + entry.radius * 2.6;
      const picked = [];
      const casters = [];
      for (const batch of batches) {
        if (batch.species !== name) continue;
        const nearBatch = boxDistance(batch.box, cameraPosition.x, cameraPosition.z) < reach;
        const shadowBatch = shadowPlanes !== null && boxDistance(batch.box, focus.x, focus.z) < shadowReach;
        if (!nearBatch && !shadowBatch) continue;
        const count = used(batch);
        const m = batch.matrices;
        for (let index = 0; index < count; index++) {
          const x = m[index * 16 + 12];
          const y = m[index * 16 + 13];
          const z = m[index * 16 + 14];
          const scale = batch.scales[index];
          const r = entry.radius * scale;
          if (nearBatch) {
            const dx = x - cameraPosition.x;
            const dy = y - cameraPosition.y;
            const dz = z - cameraPosition.z;
            if (Math.sqrt(dx * dx + dy * dy + dz * dz) - r < fadeEnd + FOLIAGE.rebuildStep) picked.push(batch, index);
          }
          if (shadowBatch && sphereInPlanes(shadowPlanes, x, y + entry.bounds.centerY * scale, z, r + FOLIAGE.rebuildStep)) casters.push(batch, index);
        }
      }
      const candidates = entry.candidates;
      const count = picked.length / 2;
      if (candidates.matrices.length < count * 16) {
        const capacity = Math.ceil(count * 1.5) + 16;
        candidates.matrices = new Float32Array(capacity * 16);
        candidates.colors = new Float32Array(capacity * 3);
        candidates.spheres = new Float32Array(capacity * 4);
      }
      for (let k = 0; k < count; k++) {
        const batch = picked[k * 2];
        const index = picked[k * 2 + 1];
        candidates.matrices.set(batch.matrices.subarray(index * 16, index * 16 + 16), k * 16);
        candidates.colors.set(batch.colors.subarray(index * 3, index * 3 + 3), k * 3);
        const scale = batch.scales[index];
        candidates.spheres[k * 4] = batch.matrices[index * 16 + 12];
        candidates.spheres[k * 4 + 1] = batch.matrices[index * 16 + 13] + entry.bounds.centerY * scale;
        candidates.spheres[k * 4 + 2] = batch.matrices[index * 16 + 14];
        candidates.spheres[k * 4 + 3] = Math.hypot(entry.bounds.width / 2, entry.bounds.height / 2) * scale;
      }
      candidates.count = count;

      const casterCount = casters.length / 2;
      reserve(entry.shadow, casterCount, entry.shadows, false);
      for (let k = 0; k < casterCount; k++) {
        const batch = casters[k * 2];
        const index = casters[k * 2 + 1];
        entry.shadow.matrices.array.set(batch.matrices.subarray(index * 16, index * 16 + 16), k * 16);
      }
      for (const caster of entry.shadows) {
        caster.count = casterCount;
        caster.visible = castShadows && casterCount > 0;
      }
      upload(entry.shadow, casterCount, false);
    }
  }

  /** Per frame: the near candidates inside the view frustum go to the GLB meshes. */
  function cullNear(camera) {
    projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projection);
    const planes = frustum.planes;
    for (const name of SPECIES) {
      const entry = species[name];
      const { matrices, colors, spheres, count } = entry.candidates;
      reserve(entry.near, count, entry.models);
      const outMatrices = entry.near.matrices.array;
      const outColors = entry.near.colors.array;
      let visible = 0;
      for (let k = 0; k < count; k++) {
        const x = spheres[k * 4];
        const y = spheres[k * 4 + 1];
        const z = spheres[k * 4 + 2];
        const radius = spheres[k * 4 + 3];
        if (!sphereInPlanes(planes, x, y, z, radius)) continue;
        outMatrices.set(matrices.subarray(k * 16, k * 16 + 16), visible * 16);
        outColors.set(colors.subarray(k * 3, k * 3 + 3), visible * 3);
        visible++;
      }
      for (const model of entry.models) {
        model.count = visible;
        model.visible = visible > 0;
      }
      upload(entry.near, visible);
    }
  }

  return {
    /** Takes over a tile's tree batch (an instanced card mesh from world.addTrees). */
    register(mesh) {
      const info = mesh.userData.treeBatch;
      const count = Math.min(info.capacity, mesh.instanceMatrix.count);
      const matrices = mesh.instanceMatrix.array.slice(0, count * 16);
      const colors = mesh.instanceColor ? mesh.instanceColor.array.slice(0, count * 3) : new Float32Array(count * 3).fill(1);
      const scales = new Float32Array(count);
      const box = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
      for (let index = 0; index < count; index++) {
        const o = index * 16;
        scales[index] = Math.max(Math.hypot(matrices[o], matrices[o + 1], matrices[o + 2]), Math.hypot(matrices[o + 4], matrices[o + 5], matrices[o + 6]));
        box.minX = Math.min(box.minX, matrices[o + 12]);
        box.maxX = Math.max(box.maxX, matrices[o + 12]);
        box.minZ = Math.min(box.minZ, matrices[o + 14]);
        box.maxZ = Math.max(box.maxZ, matrices[o + 14]);
      }
      const batch = { species: info.species, count, matrices, colors, scales, box };
      mesh.userData.treeSystemBatch = batch;
      // The tile's own mesh only carried the data.
      mesh.visible = false;
      batches.add(batch);
      cardsDirty = true;
      nearDirty = true;
    },

    unregister(mesh) {
      const batch = mesh.userData.treeSystemBatch;
      if (!batch) return;
      batches.delete(batch);
      mesh.userData.treeSystemBatch = null;
      cardsDirty = true;
      nearDirty = true;
    },

    setQuality(nextDensity, nextCastShadows) {
      if (nextDensity === density && nextCastShadows === castShadows) return;
      density = nextDensity;
      castShadows = nextCastShadows;
      cardsDirty = true;
      nearDirty = true;
    },

    /** Call once per frame before rendering; `focus` is the shadow camera's centre (the car). */
    update(camera, focus, dt = 0) {
      if (cardsDirty) rebuildCards();
      const cameraPosition = camera.getWorldPosition(_cameraPosition);
      shadowAge += dt;
      if (nearDirty || (castShadows && shadowAge > FOLIAGE.shadowRefresh) || cameraPosition.distanceToSquared(lastCamera) > FOLIAGE.rebuildStep ** 2 ||
        (castShadows && (focus.x - lastFocus.x) ** 2 + (focus.z - lastFocus.z) ** 2 > (FOLIAGE.rebuildStep / 2) ** 2)) {
        rebuildNear(cameraPosition, focus);
      }
      cullNear(camera);
    },

    stats() {
      const result = { batches: batches.size };
      for (const name of SPECIES) {
        const entry = species[name];
        result[name] = { cards: entry.cards.count, candidates: entry.candidates.count, near: entry.models[0].count, shadow: entry.shadows[0].count };
      }
      return result;
    },
  };
}

const _cameraPosition = new THREE.Vector3();

function sphereInPlanes(planes, x, y, z, radius) {
  for (let p = 0; p < 6; p++) {
    const { normal, constant } = planes[p];
    if (normal.x * x + normal.y * y + normal.z * z + constant < -radius) return false;
  }
  return true;
}

function boxDistance(box, x, z) {
  const dx = Math.max(box.minX - x, 0, x - box.maxX);
  const dz = Math.max(box.minZ - z, 0, z - box.maxZ);
  return Math.hypot(dx, dz);
}
