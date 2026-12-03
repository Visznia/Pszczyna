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
 */
export function createPostprocessing({ renderer, scene, camera }) {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType });
  const composer = new EffectComposer(renderer, target);
  const renderPass = new RenderPass(scene, camera);
  const aoPass = new GTAOPass(scene, camera, size.x, size.y);
  aoPass.normalMaterial.side = THREE.DoubleSide;
  aoPass.output = GTAOPass.OUTPUT.Default;
  // GTAO renders depth/normals with one opaque override material, so transparent and
  // alpha-tested meshes (car contact shadow, lamp light pools, tree impostor cards, fence
  // mesh) would turn into solid rectangles and leave square AO halos. Hide them for that
  // pass, next to the points/lines GTAOPass already hides.
  aoPass._overrideVisibility = function overrideVisibility() {
    const cache = this._visibilityCache;
    this.scene.traverse((object) => {
      if (!object.visible) return;
      const material = object.material;
      const seeThrough = Array.isArray(material)
        ? material.some((entry) => entry.transparent || entry.alphaTest > 0)
        : material && (material.transparent || material.alphaTest > 0);
      if (object.isPoints || object.isLine || object.isLine2 || seeThrough) {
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
      aoPass.camera = nextCamera;
    },
    /** Bloom is stronger at night, when lamps and headlights carry the image. */
    setNight(value) {
      if (value === night) return;
      night = value;
      applyBloom();
    },
    resize,
    render(dt) {
      composer.render(dt);
    },
  };
}
