import * as THREE from "three";
import { impostorBounds, loadModelParts, TREE_SPECIES_URLS } from "./world.js";

const FRAMES = 8;
const FRAME_WIDTH = 256;

/**
 * Bakes an 8-view atlas per tree species: frame k shows the GLB tree seen from the angle
 * k·45° in the tree's own frame (the impostor shader picks the frame closest to the camera).
 * The result goes into `world.textures["impostor-<species>"]`, which tile materials reference
 * by name, so this must finish before the first tile is deserialised.
 */
export async function bakeTreeImpostors(renderer, world) {
  for (const [species, url] of Object.entries(TREE_SPECIES_URLS)) {
    let texture;
    try {
      texture = bakeSpecies(renderer, await loadModelParts(url));
    } catch (error) {
      console.warn(`Nie udało się wypalić impostora drzewa (${species}):`, error);
      // Fully transparent fallback: distant trees simply vanish instead of showing white cards.
      texture = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      texture.needsUpdate = true;
    }
    world.textures[`impostor-${species}`] = texture;
  }
}

function bakeSpecies(renderer, parts) {
  const bounds = impostorBounds(parts);
  const frameHeight = Math.min(512, Math.round((FRAME_WIDTH * bounds.height) / bounds.width / 4) * 4);
  const target = new THREE.WebGLRenderTarget(FRAME_WIDTH * FRAMES, frameHeight, {
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
  });

  const scene = new THREE.Scene();
  const materials = [];
  for (const part of parts) {
    const source = part.material;
    // Albedo only: the impostor is lit in the game with its own (camera-facing) normal.
    const material = new THREE.MeshBasicMaterial({
      color: source.color?.clone().multiplyScalar(0.92) ?? new THREE.Color(0xffffff),
      map: source.map ?? null,
      vertexColors: source.vertexColors,
      alphaTest: source.alphaTest || 0,
      transparent: false,
      side: THREE.DoubleSide,
    });
    materials.push(material);
    scene.add(new THREE.Mesh(part.geometry, material));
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
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  target.scissorTest = true;
  for (let frame = 0; frame < FRAMES; frame++) {
    const angle = (frame / FRAMES) * Math.PI * 2;
    camera.position.set(Math.sin(angle) * distance, bounds.centerY, Math.cos(angle) * distance);
    camera.lookAt(0, bounds.centerY, 0);
    target.viewport.set(frame * FRAME_WIDTH, 0, FRAME_WIDTH, frameHeight);
    target.scissor.set(frame * FRAME_WIDTH, 0, FRAME_WIDTH, frameHeight);
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
  }
  target.scissorTest = false;
  renderer.setRenderTarget(previousTarget);
  renderer.setClearColor(previousClearColor, previousClearAlpha);
  renderer.shadowMap.autoUpdate = previousShadows;
  for (const material of materials) material.dispose();

  const texture = target.texture;
  texture.anisotropy = 4;
  return texture;
}
