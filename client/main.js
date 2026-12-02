import "./style.css";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { GameWorld, setModelKtx2Loader } from "./world.js";
import { createTileStreamer } from "./tileStreamer.js";
import { Car } from "./car.js";
import { FollowCamera } from "./camera.js";
import { createHud } from "./hud.js";
import { createMinimap } from "./minimap.js";
import { createSpawnPicker, getSavedSpawn } from "./spawnPicker.js";
import { createOsmEditor } from "./osmEditor.js";
import { createEnvironment, WEATHER } from "./environment.js";
import { createPostprocessing } from "./postprocessing.js";
import { bakeTreeImpostors } from "./treeImpostors.js";
import { createGrassField } from "./grassField.js";

const app = document.querySelector("#app");
const configResponse = await fetch("/config/game.json");
if (!configResponse.ok) throw new Error(`Nie udało się pobrać konfiguracji gry: ${configResponse.status}`);
const gameConfig = await configResponse.json();
const graphicsConfig = gameConfig.graphics ?? {};
const qualityPresets = graphicsConfig.qualityPresets ?? {};
const initialRenderDistance = graphicsConfig.renderDistance ?? gameConfig.camera.far ?? 2500;
const fogStartRatio = THREE.MathUtils.clamp(graphicsConfig.fogStartRatio ?? 0.42, 0.1, 0.9);

// No MSAA and no alpha: the image goes through the post-processing chain (SMAA at the end).
const renderer = new THREE.WebGLRenderer({
  antialias: false,
  powerPreference: "high-performance",
});
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = graphicsConfig.exposure ?? 1.15;
app.appendChild(renderer.domElement);

setModelKtx2Loader(new KTX2Loader().setTranscoderPath(`${import.meta.env.BASE_URL}basis/`).detectSupport(renderer));

const scene = new THREE.Scene();
const environment = createEnvironment({ renderer, scene, config: graphicsConfig });
environment.setRenderDistance(initialRenderDistance, fogStartRatio);
const sun = environment.keyLight;

await RAPIER.init();
const worldPhysics = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
// World geometry reaches physics through this sink, so the same code can record colliders in the tile worker.
const physicsSink = {
  addGround(size) {
    return worldPhysics.createCollider(RAPIER.ColliderDesc.cuboid(size / 2, 0.05, size / 2)
      .setTranslation(0, -0.05, 0)
      .setFriction(0));
  },
  addTrimesh(positions, indices, { friction = 0.5, restitution = 0 } = {}) {
    return worldPhysics.createCollider(RAPIER.ColliderDesc.trimesh(positions, indices)
      .setFriction(friction)
      .setRestitution(restitution));
  },
  removeCollider(collider) {
    worldPhysics.removeCollider(collider, false);
  },
};

const hud = createHud(app);
const loadingElement = document.querySelector("#loading");
const setLoadingText = (text) => {
  const label = loadingElement?.querySelector("span");
  if (label) label.textContent = text;
};
const worldBaseUrl = "/world-data/base.json";
const gameWorld = new GameWorld(scene, physicsSink, gameConfig);
await gameWorld.load(worldBaseUrl);
// Tile materials reference the impostor atlases by name, so they must exist before streaming.
await bakeTreeImpostors(renderer, gameWorld);
const minimap = createMinimap(app, gameWorld, gameConfig.minimap);
const spawn = getSavedSpawn(gameWorld);
const tileStreamer = createTileStreamer({
  scene,
  world: gameWorld,
  physics: physicsSink,
  minimap,
  baseUrl: worldBaseUrl,
  gameConfig,
});
// Only the neighbourhood of the spawn point has to exist before driving; the rest streams in.
const startupRadius = graphicsConfig.startupTileRadius ?? 300;
const startupTiles = tileStreamer.loadAround(spawn, startupRadius);
const startupProgress = setInterval(() => {
  const { loaded, wanted } = tileStreamer.stats();
  setLoadingText(`Budowanie okolicy… ${loaded}/${wanted}`);
}, 150);

const car = new Car(scene, worldPhysics, spawn, gameConfig.car);
await Promise.all([car.modelReady, startupTiles]);
clearInterval(startupProgress);
console.info(`Start: ${Math.round(performance.now())} ms, kafelki: ${tileStreamer.stats().loaded}`);
loadingElement?.classList.add("hidden");
const cameraController = new FollowCamera(renderer.domElement, car.object, gameConfig.camera);
// Handy from DevTools: pszczyna.tileStreamer.stats(), pszczyna.car.position …
const postprocessing = createPostprocessing({ renderer, scene, camera: cameraController.camera });
const grassField = createGrassField(scene, gameWorld);
window.pszczyna = {
  gameWorld, tileStreamer, car, scene, renderer, environment, postprocessing, camera: cameraController.camera,
};
const spawnPicker = createSpawnPicker(app, gameWorld, car);
const osmEditor = createOsmEditor(app);
const minRenderDistance = graphicsConfig.minRenderDistance ?? 600;
const maxRenderDistance = graphicsConfig.maxRenderDistance ?? 4000;
const qualityStorageKey = "pszczyna.graphics.quality";
const shadowsStorageKey = "pszczyna.graphics.shadows";
const distanceStorageKey = "pszczyna.graphics.renderDistance";
const storedQuality = localStorage.getItem(qualityStorageKey);
const initialQuality = storedQuality && qualityPresets[storedQuality]
  ? storedQuality
  : (graphicsConfig.defaultQuality ?? "medium");
if (!qualityPresets[initialQuality]) {
  throw new Error(`Nieznany preset jakości grafiki: ${initialQuality}`);
}

let currentQuality = initialQuality;
const storedShadows = localStorage.getItem(shadowsStorageKey);
let shadowsEnabled = storedShadows === null
  ? (graphicsConfig.defaultShadows ?? true)
  : storedShadows === "true";

function applyTreeQuality() {
  const preset = qualityPresets[currentQuality];
  gameWorld.setTreeQuality(preset.treeDensity, shadowsEnabled && preset.treeShadows);
}

function setGraphicsQuality(quality, persist = true) {
  const preset = qualityPresets[quality];
  if (!preset) throw new Error(`Nieznany preset jakości grafiki: ${quality}`);
  currentQuality = quality;
  renderer.setPixelRatio(Math.min(devicePixelRatio * preset.renderScale, 2));
  renderer.setSize(innerWidth, innerHeight);
  postprocessing.resize();
  postprocessing.setQuality({ ao: preset.ao ?? true, bloom: preset.bloom ?? true, aoSamples: preset.aoSamples ?? 12 });
  grassField.setDensity(preset.grassDensity ?? 70);
  if (sun.shadow.mapSize.x !== preset.shadowMapSize) {
    sun.shadow.map?.dispose();
    sun.shadow.map = null;
    sun.shadow.mapSize.set(preset.shadowMapSize, preset.shadowMapSize);
    sun.shadow.needsUpdate = true;
  }
  sun.shadow.radius = preset.shadowRadius;
  sun.shadow.blurSamples = quality === "high" ? 12 : quality === "medium" ? 8 : 4;
  applyTreeQuality();
  if (persist) localStorage.setItem(qualityStorageKey, quality);
}

function setShadowsEnabled(enabled, persist = true) {
  shadowsEnabled = enabled;
  renderer.shadowMap.enabled = enabled;
  if (sun.castShadow !== enabled) {
    sun.shadow.map?.dispose();
    sun.shadow.map = null;
    if (enabled) sun.shadow.needsUpdate = true;
  }
  sun.castShadow = enabled;
  applyTreeQuality();
  if (persist) localStorage.setItem(shadowsStorageKey, String(enabled));
}

setGraphicsQuality(currentQuality, false);
setShadowsEnabled(shadowsEnabled, false);
hud.bindGraphicsSettings({
  quality: currentQuality,
  shadows: shadowsEnabled,
  onQualityChange: (quality) => setGraphicsQuality(quality),
  onShadowsChange: (enabled) => setShadowsEnabled(enabled),
});

const storedDistance = Number(localStorage.getItem(distanceStorageKey));
const initialDistance = Number.isFinite(storedDistance) && storedDistance > 0
  ? THREE.MathUtils.clamp(storedDistance, minRenderDistance, maxRenderDistance)
  : THREE.MathUtils.clamp(initialRenderDistance, minRenderDistance, maxRenderDistance);
hud.bindRenderDistance({
  min: minRenderDistance,
  max: maxRenderDistance,
  value: initialDistance,
  onChange: (distance) => {
    cameraController.camera.far = distance;
    cameraController.camera.updateProjectionMatrix();
    environment.setRenderDistance(distance, fogStartRatio);
    localStorage.setItem(distanceStorageKey, String(distance));
  },
});

const hoursStorageKey = "pszczyna.environment.hours";
const timeFlowStorageKey = "pszczyna.environment.timeFlow";
const weatherStorageKey = "pszczyna.environment.weather";
const storedHours = Number(localStorage.getItem(hoursStorageKey));
if (localStorage.getItem(hoursStorageKey) !== null && Number.isFinite(storedHours)) environment.setTime(storedHours);
environment.setTimeFlow(localStorage.getItem(timeFlowStorageKey) === "true");
const storedWeather = localStorage.getItem(weatherStorageKey);
if (storedWeather && WEATHER[storedWeather]) environment.setWeather(storedWeather);
const environmentControls = hud.bindEnvironment({
  hours: environment.hours,
  timeFlow: environment.timeFlow,
  weather: environment.weather,
  onTimeChange: (hours) => {
    environment.setTime(hours);
    localStorage.setItem(hoursStorageKey, String(hours));
  },
  onTimeFlowChange: (enabled) => {
    environment.setTimeFlow(enabled);
    localStorage.setItem(timeFlowStorageKey, String(enabled));
  },
  onWeatherChange: (weather) => {
    environment.setWeather(weather);
    localStorage.setItem(weatherStorageKey, weather);
  },
});
let environmentUiTime = 0;

const clock = new THREE.Clock();
let fpsFrames = 0;
let fpsTime = 0;
let shadowFrame = 0;
let locationUpdateTime = 1;
const physicsStep = 1 / 60;
let physicsAccumulator = 0;
const baseFieldOfView = gameConfig.camera.fieldOfView ?? 60;

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.1);
  if (osmEditor.isOpen()) {
    physicsAccumulator = 0;
    return;
  }

  if (spawnPicker.isOpen()) {
    physicsAccumulator = 0;
  } else {
    physicsAccumulator += dt;
    while (physicsAccumulator >= physicsStep) {
      car.update(physicsStep);
      worldPhysics.step();
      car.sync();
      physicsAccumulator -= physicsStep;
    }
  }
  environment.update(dt, car.position, cameraController.camera);
  if (shadowFrame++ % 2 === 0) sun.shadow.needsUpdate = true;
  cameraController.update(dt);

  tileStreamer.update(car.position, cameraController.camera.far);
  grassField.update(car.position);
  car.setLights(Math.min(1, environment.night + (environment.weather === "clear" ? 0 : 0.25)));
  postprocessing.setNight(environment.night);
  environmentUiTime += dt;
  if (environment.timeFlow && environmentUiTime > 0.5) {
    environmentUiTime = 0;
    environmentControls.setHours(environment.hours);
    localStorage.setItem(hoursStorageKey, String(environment.hours));
  }
  minimap.update(car.position, car.object);
  const telemetry = car.getTelemetry();
  hud.update(telemetry);
  const speedRatio = THREE.MathUtils.clamp(telemetry.speedKmh / 125, 0, 1);
  const targetFieldOfView = baseFieldOfView + speedRatio * 7;
  cameraController.camera.fov = THREE.MathUtils.lerp(
    cameraController.camera.fov,
    targetFieldOfView,
    1 - Math.exp(-dt * 3)
  );
  cameraController.camera.updateProjectionMatrix();
  locationUpdateTime += dt;
  if (locationUpdateTime >= 1) {
    const location = gameWorld.getLocationInfo(car.position.x, car.position.z);
    hud.setLocation(location);
    hud.setSpeedLimit(location.speedLimit);
    locationUpdateTime = 0;
  }
  postprocessing.render(dt);

  fpsFrames++;
  fpsTime += dt;
  if (fpsTime >= 1) {
    hud.setFps(Math.round(fpsFrames / fpsTime));
    fpsFrames = 0;
    fpsTime = 0;
  }
}

addEventListener("resize", () => {
  renderer.setSize(innerWidth, innerHeight);
  postprocessing.resize();
  cameraController.camera.aspect = innerWidth / innerHeight;
  cameraController.camera.updateProjectionMatrix();
});

animate();
