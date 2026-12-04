import * as THREE from "three";
import { deinterleaveAttribute } from "three/addons/utils/BufferGeometryUtils.js";
import { applyMaterialShader } from "./materialShaders.js";

/**
 * Moves a tile's scene graph from the worker to the main thread.
 *
 * Geometry buffers are transferred (not copied). Parts of shared GLB models are sent as
 * `sharedRef` strings and resolved against the main thread's own model cache, and material
 * descriptors are deduplicated so all tiles reuse the same compiled materials. Textures are
 * names of the main thread's texture library, except per-tile images (shop signs) that
 * travel as transferable ImageBitmaps.
 */

const MATERIAL_KEYS = [
  "color", "emissive", "emissiveIntensity", "roughness", "metalness", "opacity", "transparent",
  "side", "shadowSide", "vertexColors", "flatShading", "polygonOffset", "polygonOffsetFactor", "polygonOffsetUnits",
  "depthWrite", "depthTest", "colorWrite", "alphaTest", "linewidth", "fog", "toneMapped", "wireframe", "blending",
  "envMapIntensity", "shininess", "specular",
  "clearcoat", "clearcoatRoughness", "ior", "reflectivity", "sheen", "transmission", "thickness",
];
const TEXTURE_SLOTS = ["map", "normalMap", "roughnessMap", "emissiveMap", "alphaMap"];
const SUPPORTED_MATERIALS = new Set([
  "MeshStandardMaterial", "MeshPhysicalMaterial", "MeshLambertMaterial", "MeshPhongMaterial",
  "MeshBasicMaterial", "LineBasicMaterial",
]);

function describeMaterial(material, images, transfer) {
  if (material.userData?.sharedRef) return { sharedRef: material.userData.sharedRef };
  if (!SUPPORTED_MATERIALS.has(material.type)) {
    throw new Error(`Nieobsługiwany materiał w kafelku: ${material.type}`);
  }
  const params = {};
  for (const key of MATERIAL_KEYS) {
    if (!(key in material)) continue;
    const value = material[key];
    if (value?.isColor) params[key] = value.getHex();
    else if (value !== undefined && value !== null && typeof value !== "object") params[key] = value;
  }
  if (material.normalScale && material.normalMap) params.normalScale = material.normalScale.toArray();
  const textures = {};
  for (const slot of TEXTURE_SLOTS) {
    const token = material[slot];
    if (!token?.isTextureToken) continue;
    if (token.image) {
      // Per-tile image: shipped once, referenced by index.
      if (!images.includes(token.image)) {
        images.push(token.image);
        transfer.add(token.image);
      }
      textures[slot] = { image: images.indexOf(token.image) };
    } else {
      textures[slot] = token.name;
    }
  }
  return {
    type: material.type,
    params,
    textures,
    shader: material.userData?.shader ?? null,
    shaderParams: material.userData?.shaderParams ?? null,
  };
}

function describeGeometry(geometry, transfer) {
  if (geometry.userData?.sharedRef) return { sharedRef: geometry.userData.sharedRef };
  const attributes = {};
  for (const [name, source] of Object.entries(geometry.attributes)) {
    const attribute = source.isInterleavedBufferAttribute ? deinterleaveAttribute(source) : source;
    attributes[name] = { array: attribute.array, itemSize: attribute.itemSize, normalized: attribute.normalized };
    transfer.add(attribute.array.buffer);
  }
  let index = null;
  if (geometry.index) {
    index = geometry.index.array;
    transfer.add(index.buffer);
  }
  return { attributes, index, groups: geometry.groups.length ? geometry.groups : null };
}

/** Flattens every renderable object below `root` into a transferable payload. */
export function serializeScene(root) {
  root.updateMatrixWorld(true);
  const transfer = new Set();
  const geometries = [];
  const geometryIds = new Map();
  const materials = [];
  const materialIds = new Map();
  const materialKeys = new Map();
  const images = [];
  const objects = [];

  const geometryId = (geometry) => {
    if (!geometryIds.has(geometry)) {
      geometryIds.set(geometry, geometries.length);
      geometries.push(describeGeometry(geometry, transfer));
    }
    return geometryIds.get(geometry);
  };
  const materialId = (material) => {
    if (!materialIds.has(material)) {
      const descriptor = describeMaterial(material, images, transfer);
      const key = JSON.stringify(descriptor);
      if (!materialKeys.has(key)) {
        materialKeys.set(key, materials.length);
        materials.push(descriptor);
      }
      materialIds.set(material, materialKeys.get(key));
    }
    return materialIds.get(material);
  };

  root.traverse((object) => {
    if (!object.isMesh && !object.isLineSegments) return;
    const entry = {
      kind: object.isInstancedMesh ? "instanced" : object.isLineSegments ? "lines" : "mesh",
      geometry: geometryId(object.geometry),
      material: Array.isArray(object.material) ? object.material.map(materialId) : materialId(object.material),
      matrix: object.matrixWorld.equals(IDENTITY) ? null : object.matrixWorld.toArray(),
      castShadow: object.castShadow,
      receiveShadow: object.receiveShadow,
      renderOrder: object.renderOrder,
      name: object.name,
      frustumCulled: object.frustumCulled,
      treeBatch: object.userData.treeBatch ?? null,
      detail: object.userData.detail ?? false,
      detailTier: object.userData.detailTier ?? null,
    };
    if (object.isInstancedMesh) {
      // Copy only the used instances, so trees thinned in the worker are not shipped.
      const count = object.userData.treeBatch?.capacity ?? object.count;
      entry.count = count;
      entry.instanceMatrix = object.instanceMatrix.array.slice(0, count * 16);
      transfer.add(entry.instanceMatrix.buffer);
      if (object.instanceColor) {
        entry.instanceColor = object.instanceColor.array.slice(0, count * 3);
        transfer.add(entry.instanceColor.buffer);
      }
    }
    objects.push(entry);
  });
  return { payload: { geometries, materials, images, objects }, transfer: [...transfer] };
}

const IDENTITY = new THREE.Matrix4();

/**
 * Main-thread side. `resolveShared(ref)` returns `{ geometry, material }` of an already loaded
 * model part; `textures` maps names to textures. Materials are cached across tiles unless
 * they use a per-tile image.
 */
export function createSceneDeserializer({ textures, resolveShared }) {
  const materialCache = new Map();

  function createMaterial(descriptor, tileTextures) {
    const created = new THREE[descriptor.type]();
    for (const [name, value] of Object.entries(descriptor.params)) {
      if (created[name]?.isColor) created[name].setHex(value);
      else if (name === "normalScale") created.normalScale.fromArray(value);
      else created[name] = value;
    }
    for (const [slot, source] of Object.entries(descriptor.textures ?? {})) {
      created[slot] = typeof source === "string" ? textures[source] ?? null : tileTextures[source.image];
    }
    if (descriptor.shader) {
      created.userData.shader = descriptor.shader;
      created.userData.shaderParams = descriptor.shaderParams;
      // Extra samplers of a shader patch, named like the material's own texture slots.
      const shaderTextures = descriptor.shaderParams?.textures;
      if (shaderTextures) {
        created.userData.shaderTextures = Object.fromEntries(
          Object.entries(shaderTextures).map(([uniform, name]) => [uniform, textures[name] ?? null])
        );
      }
      applyMaterialShader(created);
    }
    return created;
  }

  async function material(descriptor, tileTextures, ownedMaterials) {
    if (descriptor.sharedRef) {
      const shared = (await resolveShared(descriptor.sharedRef)).material;
      return applyMaterialShader(shared);
    }
    const usesTileImage = Object.values(descriptor.textures ?? {}).some((source) => typeof source !== "string");
    if (usesTileImage) {
      const created = createMaterial(descriptor, tileTextures);
      ownedMaterials.push(created);
      return created;
    }
    const key = JSON.stringify(descriptor);
    if (!materialCache.has(key)) materialCache.set(key, createMaterial(descriptor, tileTextures));
    return materialCache.get(key);
  }

  async function geometry(descriptor) {
    if (descriptor.sharedRef) return (await resolveShared(descriptor.sharedRef)).geometry;
    const created = new THREE.BufferGeometry();
    for (const [name, attribute] of Object.entries(descriptor.attributes)) {
      created.setAttribute(name, new THREE.BufferAttribute(attribute.array, attribute.itemSize, attribute.normalized));
    }
    if (descriptor.index) created.setIndex(new THREE.BufferAttribute(descriptor.index, 1));
    for (const group of descriptor.groups ?? []) created.addGroup(group.start, group.count, group.materialIndex);
    created.computeBoundingSphere();
    created.computeBoundingBox();
    created.userData.ownedByTile = true;
    return created;
  }

  return async function deserialize(payload) {
    const tileTextures = (payload.images ?? []).map((image) => {
      // ImageBitmaps are uploaded without flipping; sign UVs are generated top-down for this.
      const texture = new THREE.Texture(image);
      texture.flipY = false;
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = 4;
      texture.needsUpdate = true;
      return texture;
    });
    const ownedMaterials = [];
    const geometries = await Promise.all(payload.geometries.map(geometry));
    const materials = await Promise.all(payload.materials.map((entry) => material(entry, tileTextures, ownedMaterials)));
    const group = new THREE.Group();
    group.userData.ownedTextures = tileTextures;
    group.userData.ownedMaterials = ownedMaterials;
    group.userData.detailObjects = [];
    for (const entry of payload.objects) {
      const objectMaterial = Array.isArray(entry.material)
        ? entry.material.map((id) => materials[id])
        : materials[entry.material];
      let object;
      if (entry.kind === "instanced") {
        object = new THREE.InstancedMesh(geometries[entry.geometry], objectMaterial, entry.count);
        object.instanceMatrix = new THREE.InstancedBufferAttribute(entry.instanceMatrix, 16);
        object.instanceMatrix.setUsage(THREE.StaticDrawUsage);
        if (entry.instanceColor) object.instanceColor = new THREE.InstancedBufferAttribute(entry.instanceColor, 3);
        object.computeBoundingSphere();
      } else if (entry.kind === "lines") {
        object = new THREE.LineSegments(geometries[entry.geometry], objectMaterial);
      } else {
        object = new THREE.Mesh(geometries[entry.geometry], objectMaterial);
      }
      if (entry.matrix) {
        object.matrix.fromArray(entry.matrix);
        object.matrix.decompose(object.position, object.quaternion, object.scale);
      }
      object.castShadow = entry.castShadow;
      object.receiveShadow = entry.receiveShadow;
      object.renderOrder = entry.renderOrder;
      object.name = entry.name ?? "";
      if (entry.frustumCulled === false) object.frustumCulled = false;
      if (entry.treeBatch) object.userData.treeBatch = entry.treeBatch;
      if (entry.detail) {
        object.userData.detail = true;
        if (entry.detailTier) object.userData.detailTier = entry.detailTier;
        group.userData.detailObjects.push(object);
      }
      group.add(object);
    }
    group.matrixAutoUpdate = false;
    group.updateMatrixWorld(true);
    group.traverse((child) => {
      child.matrixAutoUpdate = false;
    });
    return group;
  };
}

/** Frees GPU memory of a tile; shared model parts and cached materials are kept. */
export function disposeTileGroup(group) {
  group.traverse((object) => {
    if (object.geometry?.userData.ownedByTile) object.geometry.dispose();
    if (object.isInstancedMesh) object.dispose();
  });
  for (const texture of group.userData.ownedTextures ?? []) texture.dispose();
  for (const material of group.userData.ownedMaterials ?? []) material.dispose();
}
