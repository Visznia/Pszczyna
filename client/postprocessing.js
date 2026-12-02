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
  aoPass.output = GTAOPass.OUTPUT.Default;
  aoPass.blendIntensity = 0.85;
  aoPass.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1.4, thickness: 1.2, scale: 1, samples: 12, distanceFallOff: 1 });
  aoPass.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 });
  const bloomPass = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.38, 0.55, 1.0);
  const outputPass = new OutputPass();
  const smaaPass = new SMAAPass();
  for (const pass of [renderPass, aoPass, bloomPass, outputPass, smaaPass]) composer.addPass(pass);

  function resize() {
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(innerWidth, innerHeight);
  }

  return {
    composer,
    /** `{ ao, bloom, aoSamples }` from the quality preset. */
    setQuality({ ao = true, bloom = true, aoSamples = 12 } = {}) {
      aoPass.enabled = ao;
      bloomPass.enabled = bloom;
      if (ao) aoPass.updateGtaoMaterial({ samples: aoSamples });
    },
    setCamera(nextCamera) {
      renderPass.camera = nextCamera;
      aoPass.camera = nextCamera;
    },
    /** Bloom is stronger at night, when lamps and headlights carry the image. */
    setNight(night) {
      bloomPass.strength = 0.3 + night * 0.2;
      bloomPass.threshold = 1.0 - night * 0.15;
    },
    resize,
    render(dt) {
      composer.render(dt);
    },
  };
}
