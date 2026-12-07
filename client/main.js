import "./style.css";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { GameWorld, setModelKtx2Loader } from "./world.js";
import { createTileStreamer } from "./tileStreamer.js";
import { Car, GROUND_COLLISION_GROUPS } from "./car.js";
import { CAMERA_MODES, FollowCamera, FreeCamera } from "./camera.js";
import { createHud } from "./hud.js";
import { createMinimap } from "./minimap.js";
import { createSpawnPicker, getSavedSpawn } from "./spawnPicker.js";
import { createOsmEditor } from "./osmEditor.js";
import { createEnvironment } from "./environment.js";
import { createSettingsSchema, createSettingsStore } from "./settings.js";
import { createPostprocessing } from "./postprocessing.js";
import { bakeTreeImpostors } from "./treeImpostors.js";
import { createGrassField } from "./grassField.js";
import { createTreeSystem } from "./foliage.js";
import { createLife } from "./life.js";
import { createWaterIndex, createWildlife } from "./wildlife.js";
import { WalkCamera, Walker } from "./onFoot.js";
import { applyGameConfig } from "./tuning.js";

const app = document.querySelector("#app");
// Relative to the page, so the game also runs from a subdirectory (GitHub Pages).
const BASE_URL = new URL(import.meta.env.BASE_URL, location.href).href;
// A build without the Express server (VITE_STATIC=1): no OSM file API, so no editor.
const STATIC_BUILD = import.meta.env.VITE_STATIC === "1";
const configResponse = await fetch(new URL("config/game.json", BASE_URL));
if (!configResponse.ok) throw new Error(`Nie udało się pobrać konfiguracji gry: ${configResponse.status}`);
const gameConfig = await configResponse.json();
// Every module's tunable constants (see tuning.js) take their game.json values before anything is built.
applyGameConfig(gameConfig);
const graphicsConfig = gameConfig.graphics ?? {};
/** game.json "gameplay": the main loop and switching between the car and walking. */
const gameplay = {
  physicsRate: 60,
  gravity: -9.81,
  maxPixelRatio: 2,
  /** The car follows surfaces (ground, decks) at most this high above its wheels. */
  carStepHeight: 0.6,
  exitCarMaxSpeedKmh: 6,
  /** Getting out: distance from the car's centre to the driver's side. */
  exitSideOffset: 1.6,
  enterCarDistance: 4,
  /** Half lengths of the player's car and walker that traffic keeps clear of. */
  playerCarHalfLength: 2.3,
  walkerHalfLength: 0.5,
  /** Speed (km/h) at which the speed field of view reaches its full amount, and the FOV response (1/s). */
  speedFovFullKmh: 125,
  fovResponse: 3,
  /** Extra headlight level when it rains or there is fog. */
  badWeatherLights: 0.25,
  statusFlashSeconds: 2.5,
  ...gameConfig.gameplay,
};
const qualityPresets = graphicsConfig.qualityPresets ?? {};

// No MSAA and no alpha: the image goes through the post-processing chain (SMAA at the end).
const renderer = new THREE.WebGLRenderer({
  antialias: false,
  powerPreference: "high-performance",
});
renderer.setPixelRatio(Math.min(devicePixelRatio, gameplay.maxPixelRatio));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
// PCF: filtered shadows whose edge width is the light's shadow.radius ("Miękkość cieni").
// PCFSoftShadowMap is deprecated in three r182 and falls back to unfiltered BASIC shadows.
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = graphicsConfig.exposure ?? 1.15;
app.appendChild(renderer.domElement);

setModelKtx2Loader(new KTX2Loader().setTranscoderPath(new URL("basis/", BASE_URL).href).detectSupport(renderer));

const scene = new THREE.Scene();
const environment = createEnvironment({ renderer, scene, config: graphicsConfig });
const sun = environment.keyLight;

await RAPIER.init();
const worldPhysics = new RAPIER.World({ x: 0, y: gameplay.gravity, z: 0 });
// World geometry reaches physics through this sink, so the same code can record colliders in the tile worker.
// Ground (terrain, bridge decks) is in its own collision group: the car rides on the surface
// height through its suspension (car.js) and collides only with walls (buildings, railings).
const physicsSink = {
  addGround(size, y = 0) {
    return worldPhysics.createCollider(RAPIER.ColliderDesc.cuboid(size / 2, 0.05, size / 2)
      .setTranslation(0, y - 0.05, 0)
      .setFriction(0)
      .setCollisionGroups(GROUND_COLLISION_GROUPS));
  },
  /** Terrain of one tile (see GameWorld.addTileGround); frictionless like the flat ground. */
  addHeightfield({ nrows, ncols, heights, scale, translation }) {
    return worldPhysics.createCollider(RAPIER.ColliderDesc.heightfield(nrows, ncols, heights, scale)
      .setTranslation(translation.x, translation.y, translation.z)
      .setFriction(0)
      .setCollisionGroups(GROUND_COLLISION_GROUPS));
  },
  addTrimesh(positions, indices, { friction = 0.5, restitution = 0, ground = false } = {}) {
    const desc = RAPIER.ColliderDesc.trimesh(positions, indices)
      .setFriction(friction)
      .setRestitution(restitution);
    if (ground) desc.setCollisionGroups(GROUND_COLLISION_GROUPS);
    return worldPhysics.createCollider(desc);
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
// Driving or a free camera: chosen on the loading screen while the world loads behind it.
const modeChoice = new Promise((resolve) => {
  const buttons = [...(loadingElement?.querySelectorAll(".mode-choice button") ?? [])];
  if (!buttons.length) {
    resolve("drive");
    return;
  }
  const choose = (mode) => {
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    removeEventListener("keydown", onKey);
    resolve(mode);
  };
  const onKey = (event) => {
    if (event.code === "Digit1" || event.code === "Numpad1") choose("drive");
    else if (event.code === "Digit2" || event.code === "Numpad2") choose("free");
  };
  addEventListener("keydown", onKey);
  for (const button of buttons) button.addEventListener("click", () => choose(button.dataset.mode), { once: true });
});
const worldBaseUrl = new URL("world-data/base.json", BASE_URL).href;
const gameWorld = new GameWorld(scene, physicsSink, gameConfig);
await gameWorld.load(worldBaseUrl);
// Tile materials reference the impostor atlases by name, so they must exist before streaming.
await bakeTreeImpostors(renderer, gameWorld);
// Draws every tile's trees (GLB near, lit impostor cards far) in a few instanced meshes.
const treeSystem = await createTreeSystem({ scene, world: gameWorld, shadowLight: sun });
gameWorld.treeSystem = treeSystem;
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

// The car follows the highest surface (ground or a deck) at most a kerb's step above its wheels.
const car = new Car(scene, worldPhysics, spawn, gameConfig.car, (x, z, nearY) => gameWorld.surfaceHeight(x, z, nearY, gameplay.carStepHeight));
await Promise.all([car.modelReady, startupTiles]);
clearInterval(startupProgress);
console.info(`Start: ${Math.round(performance.now())} ms, kafelki: ${tileStreamer.stats().loaded}`);
setLoadingText("Wybierz tryb, aby zacząć");
const startMode = await modeChoice;
loadingElement?.classList.add("hidden");
const cameraController = new FollowCamera(renderer.domElement, car.object, gameConfig.camera);
cameraController.groundHeight = (x, z) => gameWorld.heightAt(x, z);
// Settles the chase camera behind the car at once (a free camera starts from that view too);
// the car's model only takes its place on the first sync.
car.sync(1);
cameraController.update(10);
const freeCamera = new FreeCamera(renderer.domElement, cameraController.camera);
freeCamera.groundHeight = (x, z) => gameWorld.heightAt(x, z);
const statusElement = document.querySelector("#status");
const DRIVE_HELP = `${statusElement?.textContent ?? ""} · E — wysiądź`;
const FREE_HELP = "WASD — ruch · kliknij i ruszaj myszą — rozglądanie · Spacja/E — w górę · Q/C — w dół · Shift — szybciej · scroll — prędkość · F — powrót";
const WALK_HELP = "WASD — chodzenie · Shift — bieg · Spacja — skok · kliknij i ruszaj myszą — rozglądanie · scroll — odległość · E — wsiądź do auta";
// On foot: a character that walks into walls and cars but not into water.
const waterIndex = createWaterIndex(gameWorld);
const walker = new Walker({ scene, physics: worldPhysics, world: gameWorld, isWater: (x, z) => waterIndex.contains(x, z) });
const walkCamera = new WalkCamera(renderer.domElement, cameraController.camera, worldPhysics);
walkCamera.groundHeight = (x, z) => gameWorld.heightAt(x, z);
/** "drive", "walk" or "free"; `groundMode` is where F returns to from the free camera. */
let mode = "drive";
let groundMode = "drive";
let freeMode = false;
let statusFlash = 0;
function showHelp() {
  if (!statusElement || statusFlash > 0) return;
  statusElement.textContent = mode === "free" ? FREE_HELP : `${mode === "walk" ? WALK_HELP : DRIVE_HELP} · F — wolna kamera`;
}
function flashStatus(text) {
  if (!statusElement) return;
  statusElement.textContent = text;
  statusFlash = gameplay.statusFlashSeconds;
}
function setMode(next) {
  mode = next;
  freeMode = mode === "free";
  cameraController.paused = mode !== "drive";
  if (freeMode) freeCamera.enable();
  else freeCamera.disable();
  if (mode === "walk") {
    walkCamera.enabled = true;
  } else {
    walkCamera.disable();
  }
  walker.inputEnabled = mode === "walk";
  car.controlsEnabled = mode === "drive";
  car.keys.clear();
  document.body.classList.toggle("free-camera", freeMode);
  document.body.classList.toggle("on-foot", mode === "walk");
  showHelp();
}
const carForward = new THREE.Vector3();
function carYaw() {
  carForward.set(0, 0, -1).applyQuaternion(car.object.quaternion);
  return Math.atan2(-carForward.x, -carForward.z);
}
/** Gets out on the driver's side (left in Poland) once the car has (nearly) stopped. */
function exitCar() {
  if (car.getTelemetry().speedKmh > gameplay.exitCarMaxSpeedKmh) {
    flashStatus("Zatrzymaj auto, aby wysiąść");
    return;
  }
  const yaw = carYaw();
  const leftX = -Math.cos(yaw);
  const leftZ = Math.sin(yaw);
  const position = car.position;
  walker.enter(position.x + leftX * gameplay.exitSideOffset, position.z + leftZ * gameplay.exitSideOffset, yaw, position.y);
  walkCamera.enable(yaw);
  groundMode = "walk";
  setMode("walk");
}
function enterCar() {
  const position = car.position;
  if (Math.hypot(walker.position.x - position.x, walker.position.z - position.z) > gameplay.enterCarDistance) {
    flashStatus("Podejdź bliżej auta, aby wsiąść (E)");
    return;
  }
  walker.leave();
  groundMode = "drive";
  setMode("drive");
  // Back behind the car at once rather than flying there from the walker's camera.
  cameraController.update(10);
}
setMode(startMode === "free" ? "free" : "drive");
// Handy from DevTools: pszczyna.tileStreamer.stats(), pszczyna.car.position …
const postprocessing = createPostprocessing({ renderer, scene, camera: cameraController.camera });
const grassField = createGrassField(scene, gameWorld);
// Traffic, parked cars and pedestrians; birds and ducks.
const life = await createLife({ scene, world: gameWorld, physics: worldPhysics, camera: cameraController.camera });
const wildlife = createWildlife({ scene, world: gameWorld });
window.pszczyna = {
  gameWorld, tileStreamer, car, scene, renderer, environment, postprocessing, camera: cameraController.camera,
  treeSystem, grassField, freeCamera, life, wildlife, walker,
};
const spawnPicker = createSpawnPicker(app, gameWorld, car);
const osmEditor = STATIC_BUILD ? { isOpen: () => false } : createOsmEditor(app);
if (STATIC_BUILD) document.querySelector("#osm-editor-toggle")?.remove();
// --- settings ------------------------------------------------------------------------------
const settings = createSettingsStore(createSettingsSchema(gameConfig), { presets: qualityPresets });
let fpsLimit = 0;
let speedFov = gameConfig.camera.speedFov ?? 7;
let baseFieldOfView = gameConfig.camera.fieldOfView ?? 60;
const TONE_MAPPINGS = {
  aces: THREE.ACESFilmicToneMapping,
  agx: THREE.AgXToneMapping,
  neutral: THREE.NeutralToneMapping,
  reinhard: THREE.ReinhardToneMapping,
};

function applyResolution() {
  renderer.setPixelRatio(Math.min(devicePixelRatio * settings.get("renderScale"), gameplay.maxPixelRatio));
  renderer.setSize(innerWidth, innerHeight);
  postprocessing.resize();
}

function applyShadows() {
  const enabled = settings.get("shadows");
  const size = settings.get("shadowMapSize");
  renderer.shadowMap.enabled = enabled;
  if (sun.castShadow !== enabled || sun.shadow.mapSize.x !== size) {
    sun.shadow.map?.dispose();
    sun.shadow.map = null;
  }
  sun.castShadow = enabled;
  sun.shadow.mapSize.set(size, size);
  sun.shadow.radius = settings.get("shadowSoftness");
  sun.shadow.blurSamples = size >= 4096 ? 12 : size >= 2048 ? 8 : 4;
  sun.shadow.needsUpdate = true;
  gameWorld.setTreeQuality(settings.get("treeDensity"), enabled && settings.get("treeShadows"));
}

function applyPostprocessing() {
  const bloomStrength = settings.get("bloomStrength");
  postprocessing.setQuality({
    ao: settings.get("ao"),
    aoSamples: settings.get("aoSamples"),
    bloom: settings.get("bloom") && bloomStrength > 0,
    bloomStrength,
    antialiasing: settings.get("antialiasing"),
  });
}

function applyRenderDistance() {
  const distance = settings.get("renderDistance");
  cameraController.camera.far = distance;
  cameraController.camera.updateProjectionMatrix();
  environment.setRenderDistance(distance, settings.get("fogStart"));
}

function applyDriving() {
  Object.assign(car.assists, {
    power: settings.get("enginePower"),
    grip: settings.get("tireGrip"),
    brakes: settings.get("brakeStrength"),
    steering: settings.get("steeringSpeed"),
    steeringReturn: settings.get("steeringReturn"),
    handbrakeSlide: settings.get("handbrakeSlide"),
    stability: settings.get("stabilityAssist"),
    abs: settings.get("absAssist"),
    countersteer: settings.get("countersteerAssist"),
    driveBias: settings.get("driveBias"),
    speedLimit: settings.get("speedLimiter"),
    bodyMotion: settings.get("bodyMotion"),
  });
}

function applyLayout() {
  hud.setLayout({
    hud: settings.get("showHud"),
    speedometer: settings.get("showSpeedometer"),
    speedLimit: settings.get("showSpeedLimit"),
    fps: settings.get("showFps"),
    minimap: settings.get("showMinimap"),
    location: settings.get("showLocation"),
    controls: settings.get("showControls"),
    scale: settings.get("uiScale"),
  });
}

/** Which apply function each option needs; several options share one. */
const SETTING_APPLIERS = {
  renderScale: applyResolution,
  antialiasing: applyPostprocessing,
  fpsLimit: () => { fpsLimit = settings.get("fpsLimit"); },
  toneMapping: () => { renderer.toneMapping = TONE_MAPPINGS[settings.get("toneMapping")]; },
  exposure: () => { renderer.toneMappingExposure = settings.get("exposure"); },
  shadows: applyShadows,
  shadowMapSize: applyShadows,
  shadowSoftness: applyShadows,
  shadowDistance: () => environment.setShadowExtent(settings.get("shadowDistance")),
  treeShadows: applyShadows,
  treeDensity: applyShadows,
  ao: applyPostprocessing,
  aoSamples: applyPostprocessing,
  bloom: applyPostprocessing,
  bloomStrength: applyPostprocessing,
  renderDistance: applyRenderDistance,
  fogStart: applyRenderDistance,
  grassDensity: () => grassField.setDensity(settings.get("grassDensity")),
  hours: () => environment.setTime(settings.get("hours")),
  timeFlow: () => environment.setTimeFlow(settings.get("timeFlow")),
  dayLength: () => environment.setDayLength(settings.get("dayLength")),
  weather: () => environment.setWeather(settings.get("weather")),
  season: () => environment.setSeason(settings.get("season")),
  morningMist: () => environment.setMorningMist(settings.get("morningMist")),
  cameraMode: () => { cameraController.mode = settings.get("cameraMode"); },
  fieldOfView: () => { baseFieldOfView = settings.get("fieldOfView"); },
  speedFov: () => { speedFov = settings.get("speedFov"); },
  cameraDistance: () => { cameraController.distance = settings.get("cameraDistance"); },
  cameraHeight: () => { cameraController.height = settings.get("cameraHeight"); },
  cameraSmoothing: () => { cameraController.smoothing = settings.get("cameraSmoothing"); },
  units: () => hud.setUnits(settings.get("units")),
  minimapRange: () => minimap.setOptions({ range: settings.get("minimapRange") }),
  minimapRotate: () => minimap.setOptions({ rotate: settings.get("minimapRotate") }),
  trafficDensity: () => life.setOptions({ traffic: settings.get("trafficDensity") }),
  parkedDensity: () => life.setOptions({ parked: settings.get("parkedDensity") }),
  pedestrianDensity: () => life.setOptions({ pedestrians: settings.get("pedestrianDensity") }),
  wildlife: () => wildlife.setEnabled(settings.get("wildlife")),
};
for (const key of ["enginePower", "tireGrip", "brakeStrength", "steeringSpeed", "steeringReturn", "handbrakeSlide", "countersteerAssist", "driveBias", "absAssist", "stabilityAssist", "speedLimiter", "bodyMotion"]) {
  SETTING_APPLIERS[key] = applyDriving;
}
for (const key of ["showHud", "showSpeedometer", "showSpeedLimit", "showFps", "showMinimap", "showLocation", "showControls", "uiScale"]) {
  SETTING_APPLIERS[key] = applyLayout;
}

// Everything once at start (shared appliers run once), then each change as it happens.
for (const applier of new Set(Object.values(SETTING_APPLIERS))) applier();
settings.onChange((key, _value, source) => {
  // The clock moving on its own only refreshes the slider; the environment already has the time.
  if (source === "flow") return;
  SETTING_APPLIERS[key]?.();
});
hud.bindSettings(settings);
cameraController.onZoom = (distance) => settings.set("cameraDistance", distance);
window.pszczyna.settings = settings;

// C cycles the camera view, H hides the HUD.
addEventListener("keydown", (event) => {
  const target = event.target;
  if (event.repeat || (target instanceof HTMLElement &&
    (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)))) return;
  if (event.code === "KeyF") {
    setMode(freeMode ? groundMode : "free");
  } else if (event.code === "KeyE" && !freeMode) {
    if (mode === "drive") exitCar();
    else if (mode === "walk") enterCar();
  } else if (event.code === "KeyC" && mode === "drive") {
    const modes = CAMERA_MODES;
    settings.set("cameraMode", modes[(modes.indexOf(settings.get("cameraMode")) + 1) % modes.length]);
  } else if (event.code === "KeyH") {
    settings.set("showHud", !settings.get("showHud"));
  }
});

let environmentUiTime = 0;

const clock = new THREE.Clock();
let fpsFrames = 0;
let fpsTime = 0;
let locationUpdateTime = 1;
const physicsStep = 1 / gameplay.physicsRate;
let physicsAccumulator = 0;

let lastFrameTime = 0;

function animate(now = performance.now()) {
  requestAnimationFrame(animate);
  // Optional frame cap: skip animation frames until the interval has passed.
  if (fpsLimit > 0) {
    if (now - lastFrameTime < 1000 / fpsLimit - 2) return;
    lastFrameTime = now;
  }
  const dt = Math.min(clock.getDelta(), 0.1);
  if (osmEditor.isOpen()) {
    physicsAccumulator = 0;
    return;
  }

  if (spawnPicker.isOpen()) {
    physicsAccumulator = 0;
  } else {
    physicsAccumulator += dt;
    // Only the driver drives (the flying or walking keys must not move the car).
    if (mode !== "drive") car.keys.clear();
    while (physicsAccumulator >= physicsStep) {
      car.savePreviousState();
      car.update(physicsStep);
      walker.update(physicsStep);
      worldPhysics.step();
      physicsAccumulator -= physicsStep;
    }
  }
  car.sync(physicsAccumulator / physicsStep);
  if (walker.active) walker.draw();
  if (freeMode) freeCamera.update(dt);
  else if (mode === "walk") walkCamera.update(dt, walker);
  else cameraController.update(dt);
  // The world streams, shadows and grass grow around whatever is watched: the car, the
  // walker or the camera.
  const focus = freeMode ? cameraController.camera.position : mode === "walk" ? walker.position : car.position;
  environment.update(dt, focus, cameraController.camera);
  // Every frame: refreshing every other frame made the car's shadow lag and jump behind it.
  sun.shadow.needsUpdate = true;

  tileStreamer.update(focus, cameraController.camera.far);
  grassField.update(focus);
  car.setLights(mode === "drive" ? Math.min(1, environment.night + (environment.weather === "clear" ? 0 : gameplay.badWeatherLights)) : 0);
  postprocessing.setNight(environment.night);
  environmentUiTime += dt;
  if (environment.timeFlow && environmentUiTime > 0.5) {
    environmentUiTime = 0;
    settings.set("hours", Math.round(environment.hours * 4) / 4, "flow");
  }
  cameraController.camera.updateMatrixWorld();
  const env = { hours: environment.hours, night: environment.night, weather: environment.weather };
  const carVelocity = car.body.linvel();
  const carSpeed = Math.hypot(carVelocity.x, carVelocity.z);
  const players = [{ x: car.position.x, z: car.position.z, half: gameplay.playerCarHalfLength }];
  if (walker.active) players.push({ x: walker.position.x, z: walker.position.z, half: gameplay.walkerHalfLength });
  life.update(dt, focus, {
    players,
    playerCar: carSpeed > 0.1 ? { x: car.position.x, z: car.position.z, speed: carSpeed, dirX: carVelocity.x / carSpeed, dirZ: carVelocity.z / carSpeed } : null,
    env,
  });
  wildlife.update(dt, focus, env);
  if (statusFlash > 0) {
    statusFlash -= dt;
    if (statusFlash <= 0) showHelp();
  }
  minimap.update(focus, freeMode ? freeCamera.heading : mode === "walk" ? walker.heading : car.object);
  const telemetry = mode === "walk" ? walker.getTelemetry() : car.getTelemetry();
  hud.update(telemetry);
  const speedRatio = THREE.MathUtils.clamp(telemetry.speedKmh / gameplay.speedFovFullKmh, 0, 1);
  const targetFieldOfView = baseFieldOfView + (mode === "drive" ? speedRatio * speedFov : 0);
  cameraController.camera.fov = THREE.MathUtils.lerp(
    cameraController.camera.fov,
    targetFieldOfView,
    1 - Math.exp(-dt * gameplay.fovResponse)
  );
  cameraController.camera.updateProjectionMatrix();
  locationUpdateTime += dt;
  if (locationUpdateTime >= 1) {
    const location = gameWorld.getLocationInfo(focus.x, focus.z);
    hud.setLocation(location);
    hud.setSpeedLimit(location.speedLimit);
    locationUpdateTime = 0;
  }
  treeSystem.update(cameraController.camera, focus, dt);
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
