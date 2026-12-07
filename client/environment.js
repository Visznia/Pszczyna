import * as THREE from "three";
import { sharedUniforms } from "./materialShaders.js";
import { tunable } from "./tuning.js";

/**
 * Sky, sun/moon, fog, time of day and weather.
 *
 * The sky is a procedural shader rendered into a small cube map, which serves both as the
 * background and (through PMREM) as the environment map, so reflections always match the
 * sky. The sun position follows the real solar geometry for Pszczyna's latitude (summer
 * declination); local axes are x = east, z = south.
 */

/** Sky colours as THREE.Color, rebuilt from ENV.sky whenever the config is applied. */
let SKY = null;

/** game.json "environment": sun geometry, sky colours, weather, lights, rain. */
const ENV = tunable("environment", {
  /** Degrees; the declination is the sun's (16° ≈ early May / August). */
  latitude: 49.98,
  declination: 16,
  sky: {
    day: { zenith: "#3a6fb0", horizon: "#cfe1ec", ground: "#5f6c55" },
    sunset: { zenith: "#3e5586", horizon: "#f0a26a", ground: "#4a4640" },
    night: { zenith: "#040915", horizon: "#18233a", ground: "#0b0e12" },
    overcast: { zenith: "#8a939b", horizon: "#b9c0c4", ground: "#5b6058" },
  },
  /** Weather states: cloud cover, rain, fog (0–1) and wind strength. */
  weather: {
    clear: { overcast: 0, rain: 0, fog: 0, wind: 0.45 },
    cloudy: { overcast: 0.75, rain: 0, fog: 0.05, wind: 0.8 },
    rain: { overcast: 0.95, rain: 1, fog: 0.25, wind: 1.3 },
    fog: { overcast: 0.55, rain: 0, fog: 1, wind: 0.15 },
  },
  /** Time constants (s) of weather changes and of surfaces getting wet / drying. */
  weatherChangeSeconds: 6,
  rainChangeSeconds: 3,
  wettingSeconds: 10,
  dryingSeconds: 45,
  seasonChangeSeconds: 2.5,
  /** Snow cover in full winter (0–1). */
  winterSnow: 0.9,
  sun: { color: "#fff1cf", intensity: 3.15 },
  moonIntensity: 0.5,
  hemisphere: { sky: "#e7f1f7", ground: "#5d684f", intensity: 0.65 },
  shadow: { bias: -0.00008, normalBias: 0.12, extent: 45, far: 700, lightDistance: 300 },
  /** Dawn mist: hour of the peak and its width (h). */
  mist: { hour: 5.8, width: 1.4 },
  /** Fog never ends closer than this (m). */
  minFogDistance: 120,
  skyCubeSize: 256,
  /** Seconds between sky re-renders while it changes, and its greatest age. */
  skyRefreshSeconds: 0.5,
  skyMaxAgeSeconds: 8,
  rain: { drops: 7000, color: "#c8d2da", opacity: 0.38, nightDimming: 0.18 },
}, (env) => {
  SKY = Object.fromEntries(Object.entries(env.sky).map(([name, colors]) => [
    name, Object.fromEntries(Object.entries(colors).map(([key, color]) => [key, new THREE.Color(color)])),
  ]));
});

export const WEATHER = ENV.weather;

const skyVertex = /* glsl */ `
  varying vec3 vDirection;
  void main() {
    vDirection = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const skyFragment = /* glsl */ `
  uniform vec3 uSunDirection;
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uGround;
  uniform vec3 uSunColor;
  uniform float uOvercast;
  uniform float uNight;
  uniform float uCloudTime;
  varying vec3 vDirection;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0)), u.x), u.y);
  }
  float fbm(vec2 p) {
    float value = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < 5; i++) {
      value += noise(p) * amplitude;
      p = p * 2.03 + 17.0;
      amplitude *= 0.5;
    }
    return value;
  }

  void main() {
    vec3 direction = normalize(vDirection);
    float h = direction.y;
    vec3 color = mix(uHorizon, uZenith, pow(clamp(h, 0.0, 1.0), 0.5));
    color = mix(color, uGround, smoothstep(0.0, -0.08, h));

    float sunDot = dot(direction, uSunDirection);
    float sunVisible = 1.0 - uOvercast * 0.85;
    // Horizon glow around the sun and the disc itself.
    color += uSunColor * pow(max(sunDot, 0.0), 8.0) * 0.25 * sunVisible * (1.0 - uNight);
    color += uSunColor * pow(max(sunDot, 0.0), 180.0) * 1.2 * sunVisible;
    color += uSunColor * smoothstep(0.9993, 0.9997, sunDot) * 30.0 * sunVisible * step(0.0, h + 0.02);

    // Moon opposite the sun, stars at night.
    float moonDot = dot(direction, -uSunDirection);
    color += vec3(0.75, 0.8, 0.9) * smoothstep(0.99955, 0.9998, moonDot) * 3.0 * uNight * sunVisible;
    vec2 starCell = floor(direction.xz / max(h + 0.25, 0.05) * 420.0);
    float star = step(0.9985, hash(starCell)) * smoothstep(0.05, 0.3, h) * (0.3 + hash(starCell + 7.0) * 0.5);
    color += vec3(star) * uNight * (1.0 - uOvercast);

    // Clouds on a virtual plane above the town.
    if (h > 0.0) {
      vec2 plane = direction.xz / (h + 0.12) * 1.6 + vec2(uCloudTime * 0.012, uCloudTime * 0.004);
      float shape = fbm(plane);
      float cover = mix(0.58, 0.18, uOvercast);
      float cloud = smoothstep(cover, cover + 0.28, shape) * smoothstep(0.0, 0.18, h);
      vec3 lit = mix(vec3(1.0), uSunColor, 0.35) * (1.0 - uNight * 0.92);
      vec3 shade = mix(uHorizon, vec3(0.42, 0.45, 0.5), 0.5) * (1.0 - uNight * 0.85);
      vec3 cloudColor = mix(shade, lit, smoothstep(0.3, 1.0, shape + max(sunDot, 0.0) * 0.25));
      color = mix(color, cloudColor, cloud * 0.92);
    }
    gl_FragColor = vec4(color, 1.0);
  }
`;

const rainVertex = /* glsl */ `
  attribute float aEnd;
  uniform float uTime;
  uniform vec3 uCenter;
  uniform vec2 uWindDrift;
  varying float vAlpha;
  void main() {
    vec3 p = position;
    float fall = 13.0 + fract(p.x * 3.17) * 4.0;
    p.y = mod(p.y - uTime * fall, 32.0);
    vec3 world;
    world.x = uCenter.x + mod(p.x - uCenter.x + 30.0, 60.0) - 30.0;
    world.z = uCenter.z + mod(p.z - uCenter.z + 30.0, 60.0) - 30.0;
    world.y = uCenter.y - 8.0 + p.y;
    world += vec3(uWindDrift.x, -1.0, uWindDrift.y) * aEnd * 0.045 * fall;
    vAlpha = 1.0 - aEnd * 0.6;
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  }
`;

const rainFragment = /* glsl */ `
  uniform float uOpacity;
  uniform vec3 uColor;
  varying float vAlpha;
  void main() {
    gl_FragColor = vec4(uColor, uOpacity * vAlpha);
  }
`;

/** Unit vector to the sun for a time of day in hours (local solar time). */
export function sunDirection(hours, target = new THREE.Vector3()) {
  const LATITUDE = THREE.MathUtils.degToRad(ENV.latitude);
  const DECLINATION = THREE.MathUtils.degToRad(ENV.declination);
  const hourAngle = ((hours - 12) / 12) * Math.PI;
  const east = -Math.cos(DECLINATION) * Math.sin(hourAngle);
  const north = Math.cos(LATITUDE) * Math.sin(DECLINATION) - Math.sin(LATITUDE) * Math.cos(DECLINATION) * Math.cos(hourAngle);
  const up = Math.sin(LATITUDE) * Math.sin(DECLINATION) + Math.cos(LATITUDE) * Math.cos(DECLINATION) * Math.cos(hourAngle);
  return target.set(east, up, -north).normalize();
}

export const SEASONS = ["spring", "summer", "autumn", "winter"];

/** Meteorological seasons: March–May spring, June–August summer and so on. */
export function seasonOfDate(date) {
  return SEASONS[Math.floor(((date.getMonth() + 10) % 12) / 3)];
}

export function createEnvironment({ renderer, scene, config = {} }) {
  const state = {
    hours: config.startHour ?? 13,
    timeFlow: false,
    // Game hours per real second while time flows (one day ≈ 24 minutes).
    timeScale: config.timeScale ?? 1 / 60,
    weather: "clear",
    current: { ...WEATHER.clear },
    renderDistance: 2500,
    fogStartRatio: 0.42,
    night: 0,
    mist: 0,
    morningMist: config.morningMist !== false,
    season: null,
  };

  // --- lights -------------------------------------------------------------------------
  const keyLight = new THREE.DirectionalLight(ENV.sun.color, ENV.sun.intensity);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.bias = ENV.shadow.bias;
  keyLight.shadow.normalBias = ENV.shadow.normalBias;
  keyLight.shadow.radius = 3;
  keyLight.shadow.blurSamples = 8;
  keyLight.shadow.autoUpdate = false;
  let shadowExtent = ENV.shadow.extent;
  Object.assign(keyLight.shadow.camera, {
    left: -shadowExtent, right: shadowExtent, top: shadowExtent, bottom: -shadowExtent, near: 1, far: ENV.shadow.far,
  });
  keyLight.shadow.camera.updateProjectionMatrix();
  scene.add(keyLight, keyLight.target);
  const hemisphere = new THREE.HemisphereLight(ENV.hemisphere.sky, ENV.hemisphere.ground, ENV.hemisphere.intensity);
  scene.add(hemisphere);

  // --- sky cube + PMREM -------------------------------------------------------------------
  const skyUniforms = {
    uSunDirection: { value: new THREE.Vector3(0, 1, 0) },
    uZenith: { value: new THREE.Color() },
    uHorizon: { value: new THREE.Color() },
    uGround: { value: new THREE.Color() },
    uSunColor: { value: new THREE.Color() },
    uOvercast: { value: 0 },
    uNight: { value: 0 },
    uCloudTime: { value: 0 },
  };
  const skyScene = new THREE.Scene();
  skyScene.add(new THREE.Mesh(
    new THREE.SphereGeometry(10, 48, 24),
    new THREE.ShaderMaterial({
      uniforms: skyUniforms,
      vertexShader: skyVertex,
      fragmentShader: skyFragment,
      side: THREE.BackSide,
      depthWrite: false,
    })
  ));
  const cubeTarget = new THREE.WebGLCubeRenderTarget(ENV.skyCubeSize, { type: THREE.HalfFloatType, generateMipmaps: false });
  const cubeCamera = new THREE.CubeCamera(0.1, 100, cubeTarget);
  const pmrem = new THREE.PMREMGenerator(renderer);
  let environmentTarget = null;
  scene.background = cubeTarget.texture;
  scene.fog = new THREE.Fog(ENV.sky.day.horizon, 1000, 2500);

  // --- rain -----------------------------------------------------------------------------------
  const dropCount = ENV.rain.drops;
  const rainPositions = new Float32Array(dropCount * 6);
  const rainEnds = new Float32Array(dropCount * 2);
  for (let drop = 0; drop < dropCount; drop++) {
    const x = Math.random() * 60;
    const y = Math.random() * 32;
    const z = Math.random() * 60;
    rainPositions.set([x, y, z, x, y, z], drop * 6);
    rainEnds[drop * 2 + 1] = 1;
  }
  const rainGeometry = new THREE.BufferGeometry();
  rainGeometry.setAttribute("position", new THREE.BufferAttribute(rainPositions, 3));
  rainGeometry.setAttribute("aEnd", new THREE.BufferAttribute(rainEnds, 1));
  const rainUniforms = {
    uTime: sharedUniforms.uTime,
    uCenter: { value: new THREE.Vector3() },
    uWindDrift: { value: new THREE.Vector2(0.15, 0.05) },
    uOpacity: { value: 0 },
    uColor: { value: new THREE.Color(ENV.rain.color) },
  };
  const rain = new THREE.LineSegments(rainGeometry, new THREE.ShaderMaterial({
    uniforms: rainUniforms,
    vertexShader: rainVertex,
    fragmentShader: rainFragment,
    transparent: true,
    depthWrite: false,
  }));
  rain.frustumCulled = false;
  rain.visible = false;
  rain.renderOrder = 10;
  scene.add(rain);

  // --- per-frame state ------------------------------------------------------------------------
  const sun = new THREE.Vector3();
  const zenith = new THREE.Color();
  const horizon = new THREE.Color();
  const ground = new THREE.Color();
  const sunColor = new THREE.Color();
  const tmp = new THREE.Color();
  let skyDirty = true;
  let skyTimer = 0;
  let lastSkyHours = -1;
  let lastSkyOvercast = -1;

  function mixSky(target, key, dayAmount, nightAmount, overcast) {
    target.copy(SKY.sunset[key]).lerp(SKY.day[key], dayAmount);
    tmp.copy(SKY.overcast[key]).multiplyScalar(THREE.MathUtils.lerp(0.35, 1, dayAmount));
    target.lerp(tmp, overcast * (1 - nightAmount * 0.6));
    target.lerp(SKY.night[key], nightAmount);
    return target;
  }

  function applyAtmosphere() {
    const weather = state.current;
    sunDirection(state.hours, sun);
    const elevation = sun.y;
    const dayAmount = THREE.MathUtils.smoothstep(elevation, -0.04, 0.32);
    const nightAmount = THREE.MathUtils.smoothstep(-elevation, -0.02, 0.16);
    state.night = THREE.MathUtils.smoothstep(-elevation, -0.06, 0.1);
    mixSky(zenith, "zenith", dayAmount, nightAmount, weather.overcast);
    mixSky(horizon, "horizon", dayAmount, nightAmount, weather.overcast);
    mixSky(ground, "ground", dayAmount, nightAmount, weather.overcast);
    sunColor.setRGB(1, 0.62 + dayAmount * 0.33, 0.38 + dayAmount * 0.5);

    // Dawn mist: strongest around 6:00, gone by 9:30, suppressed by rain.
    const mistTime = Math.exp(-(((state.hours - ENV.mist.hour) / ENV.mist.width) ** 2));
    state.mist = mistTime * (1 - weather.rain) * (state.morningMist ? 1 : 0);
    const fogAmount = Math.min(1, weather.fog + state.mist);

    // Lights: the sun by day, the moon (opposite direction) by night.
    const sunUp = THREE.MathUtils.smoothstep(elevation, -0.02, 0.12);
    const light = 1 - weather.overcast * 0.72;
    if (elevation > -0.05) {
      keyLight.color.copy(sunColor);
      keyLight.intensity = ENV.sun.intensity * sunUp * light;
      keyLight.userData.direction = sun.clone();
    } else {
      keyLight.color.setRGB(0.62, 0.72, 1);
      keyLight.intensity = ENV.moonIntensity * (1 - weather.overcast * 0.8);
      keyLight.userData.direction = sun.clone().negate();
    }
    keyLight.shadow.intensity = 0.25 + 0.75 * (1 - weather.overcast);
    hemisphere.color.copy(zenith).lerp(tmp.setRGB(0.92, 0.95, 0.97), 0.55 * (1 - nightAmount));
    hemisphere.groundColor.copy(ground);
    hemisphere.intensity = THREE.MathUtils.lerp(0.2, 0.5 + weather.overcast * 0.45, dayAmount);
    scene.environmentIntensity = THREE.MathUtils.lerp(0.06, 0.45, dayAmount);

    const fogColor = scene.fog.color.copy(horizon);
    fogColor.lerp(tmp.setRGB(0.74, 0.77, 0.79).multiplyScalar(THREE.MathUtils.lerp(0.15, 1, dayAmount)), fogAmount * 0.7);
    const far = Math.max(ENV.minFogDistance, state.renderDistance * (1 - fogAmount * 0.9));
    scene.fog.far = far;
    scene.fog.near = Math.min(far * state.fogStartRatio * (1 - fogAmount * 0.85), far - 1);

    skyUniforms.uSunDirection.value.copy(sun);
    skyUniforms.uZenith.value.copy(zenith);
    skyUniforms.uHorizon.value.copy(horizon);
    skyUniforms.uGround.value.copy(ground);
    skyUniforms.uSunColor.value.copy(sunColor);
    skyUniforms.uOvercast.value = weather.overcast;
    skyUniforms.uNight.value = nightAmount;

    sharedUniforms.uNight.value = state.night;
    sharedUniforms.uWind.value = weather.wind;
  }

  function renderSky() {
    cubeCamera.update(renderer, skyScene);
    const previous = environmentTarget;
    environmentTarget = pmrem.fromCubemap(cubeTarget.texture, previous ?? undefined);
    scene.environment = environmentTarget.texture;
    lastSkyHours = state.hours;
    lastSkyOvercast = state.current.overcast;
    skyDirty = false;
  }

  function easeWeather(dt) {
    const target = WEATHER[state.weather];
    const rate = 1 - Math.exp(-dt / ENV.weatherChangeSeconds);
    for (const key of ["overcast", "fog", "wind"]) {
      state.current[key] += (target[key] - state.current[key]) * rate;
    }
    state.current.rain += (target.rain - state.current.rain) * (1 - Math.exp(-dt / ENV.rainChangeSeconds));
    // Surfaces get wet quickly and dry slowly.
    const wet = sharedUniforms.uWetness;
    const wetTarget = target.rain;
    wet.value += (wetTarget - wet.value) * (1 - Math.exp(-dt / (wetTarget > wet.value ? ENV.wettingSeconds : ENV.dryingSeconds)));
    easeSeason(1 - Math.exp(-dt / ENV.seasonChangeSeconds));
  }

  /** Moves the season weights (and snow cover) towards the chosen season; `rate` 1 jumps. */
  function easeSeason(rate) {
    if (!state.season) return;
    const weights = sharedUniforms.uSeason.value;
    const index = SEASONS.indexOf(state.season);
    const target = [0, 1, 2, 3].map((i) => (i === index ? 1 : 0));
    weights.set(
      weights.x + (target[0] - weights.x) * rate,
      weights.y + (target[1] - weights.y) * rate,
      weights.z + (target[2] - weights.z) * rate,
      weights.w + (target[3] - weights.w) * rate,
    );
    const snow = sharedUniforms.uSnow;
    snow.value += (weights.w * ENV.winterSnow - snow.value) * rate;
  }

  return {
    keyLight,
    hemisphere,
    get shadowExtent() {
      return shadowExtent;
    },
    /** Half-size (m) of the square around the car that receives sun shadows. */
    setShadowExtent(extent) {
      shadowExtent = extent;
      Object.assign(keyLight.shadow.camera, { left: -extent, right: extent, top: extent, bottom: -extent });
      keyLight.shadow.camera.updateProjectionMatrix();
      keyLight.shadow.needsUpdate = true;
    },
    /** Real minutes per game day while time flows. */
    setDayLength(minutes) {
      state.timeScale = 24 / (minutes * 60);
    },
    setMorningMist(enabled) {
      state.morningMist = enabled;
    },
    get hours() {
      return state.hours;
    },
    get night() {
      return state.night;
    },
    get weather() {
      return state.weather;
    },
    get timeFlow() {
      return state.timeFlow;
    },
    setTime(hours) {
      state.hours = ((hours % 24) + 24) % 24;
      skyDirty = true;
    },
    setTimeFlow(enabled) {
      state.timeFlow = enabled;
    },
    get season() {
      return state.season;
    },
    /** `auto` follows today's date; the first call applies at once, later ones blend. */
    setSeason(name, date = new Date()) {
      const season = name === "auto" ? seasonOfDate(date) : name;
      if (!SEASONS.includes(season)) throw new Error(`Nieznana pora roku: ${name}`);
      const first = state.season === null;
      state.season = season;
      if (first) easeSeason(1);
    },
    setWeather(name) {
      if (!WEATHER[name]) throw new Error(`Nieznana pogoda: ${name}`);
      state.weather = name;
    },
    setRenderDistance(distance, fogStartRatio = state.fogStartRatio) {
      state.renderDistance = distance;
      state.fogStartRatio = fogStartRatio;
    },
    /** Advances time and weather; centres the shadow camera and rain on `focus`. */
    update(dt, focus, camera) {
      sharedUniforms.uTime.value += dt;
      skyUniforms.uCloudTime.value += dt;
      if (state.timeFlow) state.hours = (state.hours + dt * state.timeScale) % 24;
      easeWeather(dt);
      applyAtmosphere();

      skyTimer += dt;
      const changed = Math.abs(state.hours - lastSkyHours) > 0.02 || Math.abs(state.current.overcast - lastSkyOvercast) > 0.02;
      if (skyDirty || (skyTimer > ENV.skyRefreshSeconds && changed) || skyTimer > ENV.skyMaxAgeSeconds) {
        skyTimer = 0;
        renderSky();
      }

      // Shadow camera snapped to texels so shadows do not shimmer while driving.
      const direction = keyLight.userData.direction;
      const texel = (shadowExtent * 2) / keyLight.shadow.mapSize.width;
      const centerX = Math.round(focus.x / texel) * texel;
      const centerZ = Math.round(focus.z / texel) * texel;
      keyLight.target.position.set(centerX, focus.y, centerZ);
      const lift = Math.max(direction.y, 0.12);
      const reach = ENV.shadow.lightDistance;
      keyLight.position.set(centerX + direction.x * reach, focus.y + lift * reach, centerZ + direction.z * reach);
      keyLight.target.updateMatrixWorld();
      keyLight.updateMatrixWorld();

      const rainAmount = state.current.rain;
      rain.visible = rainAmount > 0.02;
      rainUniforms.uOpacity.value = rainAmount * (ENV.rain.opacity - state.night * ENV.rain.nightDimming);
      rainUniforms.uCenter.value.copy(camera.position);
      rainUniforms.uWindDrift.value.set(0.12 * state.current.wind, 0.05 * state.current.wind);
    },
    dispose() {
      cubeTarget.dispose();
      environmentTarget?.dispose();
      pmrem.dispose();
    },
  };
}
