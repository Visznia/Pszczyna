import * as THREE from "three";
import { impostorBounds, loadModelParts, TREE_SPECIES_URLS } from "./world.js";

export const IMPOSTOR_FRAMES = 12;
const FRAMES = IMPOSTOR_FRAMES;
const FRAME_WIDTH = 256;

/**
 * Bakes an 8-view atlas per tree species: frame k shows the GLB tree seen from the angle
 * k·30° in the tree's own frame (the impostor shader blends the two frames around the
 * viewing direction), plus a matching atlas of normals in the bake camera's view space, so
 * far trees are lit per pixel like the GLB ones.
 * The results go into `world.textures["impostor-<species>"]` and `["impostor-normal-<species>"]`.
 */
export async function bakeTreeImpostors(renderer, world) {
  for (const [species, url] of Object.entries(TREE_SPECIES_URLS)) {
    let textures;
    try {
      textures = bakeSpecies(renderer, await loadModelParts(url));
    } catch (error) {
      console.warn(`Nie udało się wypalić impostora drzewa (${species}):`, error);
      // Fully transparent fallback: distant trees simply vanish instead of showing white cards.
      const albedo = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      albedo.needsUpdate = true;
      const normal = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
      normal.needsUpdate = true;
      textures = { albedo, normal };
    }
    world.textures[`impostor-${species}`] = textures.albedo;
    world.textures[`impostor-normal-${species}`] = textures.normal;
  }
}

function bakeSpecies(renderer, parts) {
  const bounds = impostorBounds(parts);
  const frameHeight = Math.min(512, Math.round((FRAME_WIDTH * bounds.height) / bounds.width / 4) * 4);
  const makeTarget = () => new THREE.WebGLRenderTarget(FRAME_WIDTH * FRAMES, frameHeight, {
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
  });
  const target = makeTarget();
  const normalTarget = makeTarget();

  const scene = new THREE.Scene();
  const materials = [];
  for (const part of parts) {
    const source = part.material;
    // Unlit albedo: the impostor is lit in the game with the baked normals.
    const material = new THREE.MeshBasicMaterial({
      color: source.color?.clone() ?? new THREE.Color(0xffffff),
      map: source.map ?? null,
      vertexColors: source.vertexColors,
      alphaTest: source.alphaTest || 0,
      transparent: false,
      side: THREE.DoubleSide,
    });
    materials.push(material);
    const mesh = new THREE.Mesh(part.geometry, material);
    // Second pass: view-space normals (MeshNormalMaterial packs them as n * 0.5 + 0.5).
    mesh.userData.normalMaterial = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide, flatShading: source.flatShading ?? false });
    materials.push(mesh.userData.normalMaterial);
    scene.add(mesh);
  }

  const halfWidth = bounds.width / 2;
  const halfHeight = bounds.height / 2;
  const camera = new THREE.OrthographicCamera(-halfWidth, halfWidth, halfHeight, -halfHeight, 0.1, bounds.width * 4 + 10);
  const distance = bounds.width * 2 + 5;

  const previousTarget = renderer.getRenderTarget();
  const previousClearColor = renderer.getClearColor(new THREE.Color());
  const previousClearAlpha = renderer.getClearAlpha();
  const previousShadows = renderer.shadowMap.autoUpdate;
  renderer.shadowMap.autoUpdate = false;
  const renderFrames = (renderTarget, clearColor) => {
    renderer.setRenderTarget(renderTarget);
    renderer.setClearColor(clearColor, 0);
    renderer.clear();
    renderTarget.scissorTest = true;
    for (let frame = 0; frame < FRAMES; frame++) {
      const angle = (frame / FRAMES) * Math.PI * 2;
      camera.position.set(Math.sin(angle) * distance, bounds.centerY, Math.cos(angle) * distance);
      camera.lookAt(0, bounds.centerY, 0);
      camera.updateMatrixWorld();
      renderTarget.viewport.set(frame * FRAME_WIDTH, 0, FRAME_WIDTH, frameHeight);
      renderTarget.scissor.set(frame * FRAME_WIDTH, 0, FRAME_WIDTH, frameHeight);
      renderer.setRenderTarget(renderTarget);
      renderer.render(scene, camera);
    }
    renderTarget.scissorTest = false;
  };
  renderFrames(target, 0x000000);
  const albedoMaterials = new Map(scene.children.map((mesh) => [mesh, mesh.material]));
  for (const mesh of scene.children) mesh.material = mesh.userData.normalMaterial;
  // Background normal faces the camera, so mip levels blur edges towards a neutral normal.
  renderFrames(normalTarget, new THREE.Color().setRGB(0.5, 0.5, 1, THREE.LinearSRGBColorSpace));
  for (const [mesh, material] of albedoMaterials) mesh.material = material;
  renderer.setRenderTarget(previousTarget);
  renderer.setClearColor(previousClearColor, previousClearAlpha);
  renderer.shadowMap.autoUpdate = previousShadows;
  for (const material of materials) material.dispose();

  target.texture.anisotropy = 4;
  normalTarget.texture.anisotropy = 4;
  return { albedo: target.texture, normal: normalTarget.texture };
}
