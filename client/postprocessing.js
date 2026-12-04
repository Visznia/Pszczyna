import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";

/**
 * Render → GTAO (ambient occlusion) → bloom (lamps, signals, sun) → tone mapping → SMAA.
 * The scene is rendered into a half-float target, so emissive values above 1 survive until
 * the bloom pass. SMAA replaces MSAA, which a post-processed target would not get anyway.
 *
 * GTAO draws its own normal/depth pass of the scene. It uses a copy of the camera with a short
 * far plane: the AO radius is well under a pixel beyond it, so far geometry would cost a whole
 * second scene pass for nothing, and the shorter depth range is more precise near the car.
 *
 * GTAO runs at half resolution (its G-buffer, AO and denoise targets): AO is soft and low
 * frequency, and on an integrated GPU the full-resolution pass cost as much as a third of the
 * frame. The final blend samples the half-size result with linear filtering.
 */
const AO_FAR = 150;
const AO_MIN_PIXELS = 3;
const AO_RESOLUTION = 0.5;
export function createPostprocessing({ renderer, scene, camera }) {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  // Stencil: the tiles' ground marks where it is drawn, so the coarse base ground skips it.
  const target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, stencilBuffer: true });
  const composer = new EffectComposer(renderer, target);
  const renderPass = new RenderPass(scene, camera);
  let viewCamera = camera;
  const aoCamera = camera.clone();
  const syncAoCamera = () => {
    aoCamera.copy(viewCamera, false);
    aoCamera.far = Math.min(viewCamera.far, AO_FAR);
    aoCamera.updateProjectionMatrix();
    aoCamera.updateMatrixWorld();
  };
  syncAoCamera();
  const aoSize = (value) => Math.max(1, Math.round(value * AO_RESOLUTION));
  const aoPass = new GTAOPass(scene, aoCamera, aoSize(size.x), aoSize(size.y));
  const setAoPassSize = aoPass.setSize.bind(aoPass);
  aoPass.setSize = (width, height) => setAoPassSize(aoSize(width), aoSize(height));
  // AO is multiplied onto the image in place. GTAO's default output first copies the whole
  // image into the other buffer and blends there: one full-screen pass more for nothing.
  aoPass.output = GTAOPass.OUTPUT.Off;
  aoPass.needsSwap = false;
  const renderAoPass = aoPass.render.bind(aoPass);
  aoPass.render = (renderer, writeBuffer, readBuffer, ...rest) => {
    renderAoPass(renderer, writeBuffer, readBuffer, ...rest);
    aoPass.blendMaterial.uniforms.intensity.value = aoPass.blendIntensity;
    aoPass.blendMaterial.uniforms.tDiffuse.value = aoPass.pdRenderTarget.texture;
    aoPass._renderPass(renderer, aoPass.blendMaterial, readBuffer);
  };
  // GTAO renders depth/normals with one opaque override material, so transparent and
  // alpha-tested meshes (car contact shadow, lamp light pools, tree impostor cards, fence
  // mesh) would turn into solid rectangles and leave square AO halos. Hide them for that
  // pass, next to the points/lines GTAOPass already hides.
  // Objects whose bounding sphere spans only a few pixels get no visible AO either, but each
  // would cost a draw call in that pass: they are skipped too.
  const sphere = new THREE.Sphere();
  const aoCameraPosition = new THREE.Vector3();
  aoPass._overrideVisibility = function overrideVisibility() {
    const cache = this._visibilityCache;
    this.camera.getWorldPosition(aoCameraPosition);
    // Projected radius in pixels = radius / distance * pixelsPerUnit.
    const pixelsPerUnit = (this.normalRenderTarget.height / 2) / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const minimumRatio = AO_MIN_PIXELS / pixelsPerUnit;
    this.scene.traverse((object) => {
      if (!object.visible) return;
      const material = object.material;
      const seeThrough = Array.isArray(material)
        ? material.some((entry) => entry.transparent || entry.alphaTest > 0)
        : material && (material.transparent || material.alphaTest > 0);
      let tiny = false;
      if (object.isMesh && !seeThrough) {
        const bounds = object.isInstancedMesh ? object.boundingSphere : object.geometry.boundingSphere;
        if (bounds && (!object.isInstancedMesh || object.count > 0)) {
          sphere.copy(bounds).applyMatrix4(object.matrixWorld);
          const distance = sphere.center.distanceTo(aoCameraPosition) - sphere.radius;
          tiny = distance > 0 && sphere.radius < distance * minimumRatio;
        }
      }
      // Grass tufts (userData.noAO) are shaded dark at the root instead: thin blades only add
      // noise to AO and would cost a second pass of every tuft.
      if (object.isPoints || object.isLine || object.isLine2 || seeThrough || tiny || object.userData.noAO) {
        object.visible = false;
        cache.push(object);
      }
    });
  };
  aoPass.blendIntensity = 0.85;
  aoPass.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1.4, thickness: 1.2, scale: 1, samples: 12, distanceFallOff: 1 });
  aoPass.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 });
  const bloomPass = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.38, 0.55, 1.0);
  const outputPass = new OutputPass();
  const smaaPass = new SMAAPass();
  for (const pass of [renderPass, aoPass, bloomPass, outputPass, smaaPass]) composer.addPass(pass);
  let bloomScale = 1;
  let night = 0;
  const applyBloom = () => {
    bloomPass.strength = (0.3 + night * 0.2) * bloomScale;
    bloomPass.threshold = 1.0 - night * 0.15;
  };

  function resize() {
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(innerWidth, innerHeight);
  }

  return {
    composer,
    /** `{ ao, bloom, aoSamples, bloomStrength, antialiasing }`; omitted fields stay as they are. */
    setQuality({ ao, bloom, aoSamples, bloomStrength, antialiasing } = {}) {
      if (ao !== undefined) aoPass.enabled = ao;
      if (bloom !== undefined) bloomPass.enabled = bloom;
      if (aoSamples !== undefined) aoPass.updateGtaoMaterial({ samples: aoSamples });
      if (bloomStrength !== undefined) {
        bloomScale = bloomStrength;
        applyBloom();
      }
      // The last enabled pass renders to the screen, so SMAA can simply be switched off.
      if (antialiasing !== undefined) smaaPass.enabled = antialiasing;
    },
    setCamera(nextCamera) {
      renderPass.camera = nextCamera;
      viewCamera = nextCamera;
    },
    /** Bloom is stronger at night, when lamps and headlights carry the image. */
    setNight(value) {
      if (value === night) return;
      night = value;
      applyBloom();
    },
    resize,
    render(dt) {
      if (aoPass.enabled) syncAoCamera();
      composer.render(dt);
    },
  };
}
