import * as THREE from "three";
import { RELIEF } from "./terrain.js";
import { tunable } from "./tuning.js";

/**
 * Shader extensions for world materials. Materials built in the tile worker only carry
 * `userData.shader` (and JSON-able `userData.shaderParams`); the main thread calls
 * `applyMaterialShader` after deserialising, so the worker never needs GLSL or uniforms.
 */

export const sharedUniforms = {
  uTime: { value: 0 },
  uNight: { value: 0 },
  uWetness: { value: 0 },
  uWind: { value: 0.5 },
  uLodFadeStart: { value: 150 },
  uLodFadeEnd: { value: 190 },
  uGrassCenter: { value: new THREE.Vector3() },
  uGrassRadius: { value: 44 },
  /** Season weights (spring, summer, autumn, winter), blended smoothly when changed. */
  uSeason: { value: new THREE.Vector4(0, 1, 0, 0) },
  /** Snow cover 0–1 (winter). */
  uSnow: { value: 0 },
  /** groundLook: (large-scale variation, bare earth) strengths. */
  uGroundLook: { value: new THREE.Vector2(1, 0.35) },
};

/** Look of natural ground (shader `ground`) and of ragged land-use edges (`fringe`). */
const GROUND_LOOK = tunable("groundLook", {
  // Large-scale (150–400 m) drift between dry, yellowish and lush, deep-green stretches (0 = off).
  macroVariation: 1,
  // Patches of bare, worn earth showing through the grass (0 = none).
  bareEarth: 0.35,
  // Size (m) of the clumps a land use frays into along its edge.
  fringeClump: 2.6,
}, (look) => sharedUniforms.uGroundLook.value.set(Number(look.macroVariation) || 0, Number(look.bareEarth) || 0));

/** Stand-ins for textures a material may lack (unit tests, missing library entries). */
const WHITE_TEXTURE = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
WHITE_TEXTURE.needsUpdate = true;
const FLAT_NORMAL_TEXTURE = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
FLAT_NORMAL_TEXTURE.needsUpdate = true;

const COMMON = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform float uWetness;
uniform float uWind;
uniform float uLodFadeStart;
uniform float uLodFadeEnd;
uniform vec4 uSeason;
uniform float uSnow;
uniform vec2 uGroundLook;
float pszHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float pszNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(pszHash(i), pszHash(i + vec2(1.0, 0.0)), u.x),
             mix(pszHash(i + vec2(0.0, 1.0)), pszHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
/** 0–1 large-scale (150–400 m) dryness of natural ground: 0 damp and deep green, 1 sun-dried. */
float pszGroundMacro(vec2 p) {
  return pszNoise(p * 0.0042 + vec2(3.7, -1.3)) * 0.65 + pszNoise(p * 0.011 - 9.1) * 0.35;
}
/** Colour factor of the large-scale drift, with a cooler bluish-green cast here and there. */
vec3 pszGroundMacroTint(vec2 p) {
  vec3 tint = mix(vec3(0.84, 0.97, 0.8), vec3(1.16, 1.05, 0.74), smoothstep(0.22, 0.78, pszGroundMacro(p)));
  tint *= mix(vec3(1.0), vec3(0.9, 0.98, 1.06), smoothstep(0.55, 0.85, pszNoise(p * 0.0063 - 21.3)) * 0.8);
  return mix(vec3(1.0), tint, uGroundLook.x);
}
/** Lawn and meadow colour through the year. */
vec3 pszSeasonGrass(vec3 c) {
  return c * (vec3(0.93, 1.07, 0.86) * uSeason.x + uSeason.y + vec3(1.2, 0.96, 0.62) * uSeason.z + vec3(0.9, 0.88, 0.8) * uSeason.w);
}
/**
 * Leaves through the year: fresh in spring, orange to yellow in autumn and dull in winter for
 * deciduous trees; only the green (leafy) part of a colour changes, bark stays as it is.
 */
vec3 pszSeasonFoliage(vec3 c, float variation, float deciduous) {
  float leafy = clamp((c.g - max(c.r, c.b)) * 8.0, 0.0, 1.0);
  float light = (c.r + c.g + c.b) / 3.0;
  vec3 autumnHue = mix(vec3(1.05, 0.42, 0.1), vec3(1.0, 0.78, 0.2), variation) * light * 1.25;
  vec3 autumn = mix(c * vec3(1.08, 1.0, 0.8), autumnHue, deciduous * smoothstep(0.15, 0.55, variation + 0.25));
  vec3 winter = mix(c * vec3(0.85, 0.9, 0.85), light * vec3(0.8, 0.66, 0.48), deciduous * 0.85);
  vec3 seasonal = c * vec3(0.95, 1.08, 0.84) * uSeason.x + c * uSeason.y + autumn * uSeason.z + winter * uSeason.w;
  return mix(c, seasonal, leafy);
}
/** Snow on surfaces facing up (up = world normal y), patchy where it is thin. */
float pszSnowAmount(vec3 world, float up) {
  float patches = pszNoise(world.xz * 0.35) * 0.6 + pszNoise(world.xz * 2.3) * 0.4;
  return uSnow * smoothstep(0.3, 0.8, up) * smoothstep(0.2, 0.55, patches + uSnow * 0.25);
}
`;

// gl_FragCoord exists only in fragment shaders.
const FRAGMENT_COMMON = /* glsl */ `
float pszDither() {
  return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
}
`;

function bindUniforms(shader, extra = {}) {
  Object.assign(shader.uniforms, sharedUniforms, extra);
  shader.vertexShader = COMMON + shader.vertexShader;
  shader.fragmentShader = COMMON + FRAGMENT_COMMON + shader.fragmentShader;
}

function replace(source, include, code, position = "after") {
  if (!source.includes(include)) throw new Error(`Brak fragmentu shadera ${include}`);
  return source.replace(include, position === "after" ? `${include}\n${code}` : `${code}\n${include}`);
}

/** Adds `vPszWorld` (world position, instancing included) to both stages; idempotent. */
function addWorldPosition(shader) {
  if (shader.vertexShader.includes("vPszWorld =")) return;
  shader.vertexShader = "varying vec3 vPszWorld;\n" + replace(shader.vertexShader, "#include <project_vertex>", /* glsl */ `
    vec4 pszWorld4 = vec4(transformed, 1.0);
    #ifdef USE_INSTANCING
      pszWorld4 = instanceMatrix * pszWorld4;
    #endif
    vPszWorld = (modelMatrix * pszWorld4).xyz;
  `, "before");
  shader.fragmentShader = "varying vec3 vPszWorld;\n" + shader.fragmentShader;
}

/** Whitens up-facing surfaces under snow (before lighting, after normals are known). */
function addSnow(shader, strength = 1) {
  addWorldPosition(shader);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <emissivemap_fragment>", /* glsl */ `
    if (uSnow > 0.001) {
      vec3 pszUpNormal = inverseTransformDirection(normal, viewMatrix);
      float pszSnow = pszSnowAmount(vPszWorld, pszUpNormal.y) * ${strength.toFixed(3)};
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.9, 0.92, 0.96), pszSnow);
      roughnessFactor = mix(roughnessFactor, 0.7, pszSnow);
    }
  `, "before");
}

const WORLD_POSITION_VARYING = {
  vertexHead: "varying vec3 vPszWorld;",
  vertexBody: "vPszWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;",
};

/**
 * Ragged land-use edges (shaderParams.fringe): the per-vertex `fringe` attribute runs from 0
 * at the polygon's edge to 1 at the outer side of a strip laid around it; fragments are
 * dropped where noise clumps fall below it, so the land use frays out into its neighbour in
 * patches instead of ending on a line. Opaque (discard), so the painter's order is kept.
 * Needs vPszWorld in the fragment stage.
 */
function addFringe(shader, material) {
  if (!material?.userData?.shaderParams?.fringe) return;
  shader.vertexShader = "attribute float fringe;\nvarying float vPszFringe;\n" +
    replace(shader.vertexShader, "#include <begin_vertex>", "vPszFringe = fringe;");
  const scale = (1 / Math.max(0.3, Number(GROUND_LOOK.fringeClump) || 2.6)).toFixed(4);
  shader.fragmentShader = "varying float vPszFringe;\n" + replace(shader.fragmentShader, "#include <clipping_planes_fragment>", /* glsl */ `
    if (vPszFringe > 0.001) {
      vec2 pszFq = vPszWorld.xz * ${scale};
      float pszClump = pszNoise(pszFq) * 0.55 + pszNoise(pszFq * 2.7 + 13.1) * 0.3 + pszNoise(pszFq * 7.3 - 5.7) * 0.15;
      if (pszClump < vPszFringe * 1.15 - 0.08) discard;
    }
  `);
}

/** Wet asphalt and paving: darker, glossier, with puddles in noise-shaped hollows. */
function wet(shader, material) {
  bindUniforms(shader);
  shader.vertexShader = WORLD_POSITION_VARYING.vertexHead + replace(
    shader.vertexShader, "#include <begin_vertex>", WORLD_POSITION_VARYING.vertexBody
  );
  addFringe(shader, material);
  shader.fragmentShader = "varying vec3 vPszWorld;\n" + replace(
    shader.fragmentShader,
    "#include <roughnessmap_fragment>",
    /* glsl */ `
    float pszPuddle = smoothstep(0.58, 0.72, pszNoise(vPszWorld.xz * 0.18) * 0.7 + pszNoise(vPszWorld.xz * 0.9) * 0.3);
    roughnessFactor = mix(roughnessFactor, mix(0.32, 0.03, pszPuddle), uWetness);
    diffuseColor.rgb *= mix(1.0, mix(0.7, 0.5, pszPuddle), uWetness);
    `
  );
  // Roads are ploughed: only a little slush stays in patches.
  addSnow(shader, 0.35);
}

/**
 * Concrete and stone (kerbs, steps, plinths, bridges): grain and weathering stains drawn in
 * world space, so the geometry needs no UVs; a little bump from the grain. Darker when wet.
 */
function concrete(shader) {
  bindUniforms(shader);
  addWorldPosition(shader);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <color_fragment>", /* glsl */ `
    vec3 pszC = vPszWorld;
    // Grain fades to its average once it gets smaller than a pixel.
    float pszGrainFade = clamp(1.0 - length(fwidth(pszC)) * 5.0, 0.0, 1.0);
    float pszGrain = mix(0.5, pszNoise(pszC.xz * 7.0 + pszC.y * 5.3) * 0.6 + pszNoise(pszC.zx * 17.0 - pszC.y * 13.1) * 0.4, pszGrainFade);
    float pszStain = smoothstep(0.5, 0.9, pszNoise(pszC.xz * 0.6 + pszC.y * 0.9 + 7.0));
    float pszDirt = smoothstep(0.55, 0.85, pszNoise(pszC.xz * 2.2 - pszC.y * 1.7));
    diffuseColor.rgb *= (0.88 + 0.2 * pszGrain) * mix(1.0, 0.8, pszStain * 0.8) * mix(1.0, 0.9, pszDirt);
    diffuseColor.rgb *= mix(1.0, 0.68, uWetness);
  `);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <roughnessmap_fragment>", /* glsl */ `
    roughnessFactor = mix(roughnessFactor, 0.45, uWetness * (1.0 - pszDirt * 0.5));
  `);
  addSnow(shader, 0.7);
}

/**
 * Grass ground: breaks texture tiling with a second, rotated and scaled sample blended by
 * noise, and adds large dry/lush patches in world space. Gets darker when wet.
 */
function ground(shader, material) {
  bindUniforms(shader);
  shader.vertexShader = WORLD_POSITION_VARYING.vertexHead + replace(
    shader.vertexShader, "#include <begin_vertex>", WORLD_POSITION_VARYING.vertexBody
  );
  addFringe(shader, material);
  // shaderParams.depthDrop (a tile's ground): depth is written as if the surface lay that many
  // metres lower, so ground layers painted on it (no depth writes) and ditches pass the test
  // while a hill still hides what lies behind it.
  // The vertex keeps its true clip position and the lowered depth is worked out per fragment:
  // a depth patched into gl_Position.z is not linear in clip space, so triangles cut by the
  // near plane (the ground right under and behind the camera) got wrong depths after
  // clipping, came out in front of the road and made it flicker while driving.
  const depthDrop = Number(material?.userData?.shaderParams?.depthDrop);
  if (depthDrop > 0) {
    shader.vertexShader = "varying vec2 vPszDropDepth;\n" + replace(shader.vertexShader, "#include <project_vertex>", /* glsl */ `
      vec4 pszDropClip = projectionMatrix * vec4(mvPosition.xyz - ${depthDrop.toFixed(3)} * (viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz, 1.0);
      vPszDropDepth = pszDropClip.zw;
    `);
    shader.fragmentShader = "varying vec2 vPszDropDepth;\n" + replace(shader.fragmentShader, "#include <clipping_planes_fragment>", /* glsl */ `
      // Never nearer than the surface itself (looking up, the lowered point can come closer).
      gl_FragDepth = vPszDropDepth.y > 0.0
        ? clamp(0.5 * vPszDropDepth.x / vPszDropDepth.y + 0.5, gl_FragCoord.z, 1.0)
        : gl_FragCoord.z;
    `);
  }
  shader.fragmentShader = "varying vec3 vPszWorld;\n" + replace(
    shader.fragmentShader,
    "#include <map_fragment>",
    /* glsl */ `
    #ifdef USE_MAP
      vec2 pszUv2 = mat2(0.8, -0.6, 0.6, 0.8) * vMapUv * 0.43 + vec2(0.31, 0.17);
      vec4 pszSecond = texture2D(map, pszUv2);
      float pszMix = smoothstep(0.35, 0.65, pszNoise(vPszWorld.xz * 0.11));
      vec4 pszFirst = texture2D(map, vMapUv);
      diffuseColor.rgb /= max(pszFirst.rgb, vec3(1e-3));
      diffuseColor.rgb *= mix(pszFirst.rgb, pszSecond.rgb, pszMix * 0.6);
    #endif
    float pszDry = smoothstep(0.5, 0.85, pszNoise(vPszWorld.xz * 0.025) * 0.7 + pszNoise(vPszWorld.xz * 0.09) * 0.3);
    float pszLush = smoothstep(0.55, 0.85, pszNoise(vPszWorld.xz * 0.04 + 17.0));
    diffuseColor.rgb *= mix(vec3(1.0), vec3(1.12, 1.03, 0.72), pszDry * 0.55);
    diffuseColor.rgb *= mix(vec3(1.0), vec3(0.8, 0.92, 0.78), pszLush * 0.5);
    // Large-scale drift (150–400 m): sun-dried, yellowish stretches against deep-green, damp ones.
    diffuseColor.rgb *= pszGroundMacroTint(vPszWorld.xz);
    // Worn, bare earth showing through (~5–15 m patches), more of it in the dry stretches.
    float pszBare = smoothstep(0.74, 0.9, pszNoise(vPszWorld.xz * 0.085 + 41.0) * 0.7 + pszNoise(vPszWorld.xz * 0.55 - 3.0) * 0.3);
    pszBare *= smoothstep(0.3, 0.7, pszGroundMacro(vPszWorld.xz)) * uGroundLook.y;
    vec3 pszEarth = vec3(0.24, 0.19, 0.13) * (0.75 + 0.5 * pszNoise(vPszWorld.xz * 1.9));
    diffuseColor.rgb = mix(diffuseColor.rgb, pszEarth, pszBare);
    diffuseColor.rgb *= mix(1.0, 0.72, uWetness);
    diffuseColor.rgb = pszSeasonGrass(diffuseColor.rgb);
    `
  );
  // Bumps finer than the geometry's micro-relief (terrain.relief.bump): shading only, faded
  // out where a bump gets smaller than a few pixels.
  const bump = Math.max(0, Number(RELIEF.enabled ? RELIEF.bump : 0) || 0);
  if (bump > 0) {
    shader.fragmentShader = replace(shader.fragmentShader, "#include <normal_fragment_maps>", /* glsl */ `
    {
      vec2 pszP = vPszWorld.xz;
      float pszFade = clamp(1.0 - length(fwidth(pszP)) / 0.6, 0.0, 1.0);
      if (pszFade > 0.0) {
        const float e = 0.25;
        #define PSZ_BUMP(q) (pszNoise((q) * 0.55) + 0.45 * pszNoise((q) * 1.7 + 3.1))
        float h0 = PSZ_BUMP(pszP);
        vec2 grad = vec2(PSZ_BUMP(pszP + vec2(e, 0.0)) - h0, PSZ_BUMP(pszP + vec2(0.0, e)) - h0) / e;
        #undef PSZ_BUMP
        vec3 tilt = vec3(-grad.x, 0.0, -grad.y) * ${(bump * 0.45).toFixed(3)} * pszFade;
        normal = normalize(normal + (viewMatrix * vec4(tilt, 0.0)).xyz);
      }
    }
    `);
  }
  addSnow(shader, 1);
}

/**
 * Farmland: crops drawn procedurally per field. Per-vertex `fieldInfo` = (crop, row
 * direction x, row direction z, seed); crops: 0 cereal, 1 rapeseed, 2 maize, 3 root crops /
 * ploughland, 4 hay meadow. Rows, tramlines and colours follow the season.
 */
function field(shader) {
  bindUniforms(shader);
  shader.vertexShader = "attribute vec4 fieldInfo;\nvarying vec4 vField;\n" +
    replace(shader.vertexShader, "#include <begin_vertex>", "vField = fieldInfo;");
  addWorldPosition(shader);
  shader.fragmentShader = "varying vec4 vField;\n" + replace(shader.fragmentShader, "#include <color_fragment>", /* glsl */ `
    {
      vec2 pszDir = normalize(vField.yz + vec2(1e-5, 0.0));
      float crop = floor(vField.x + 0.5);
      float seed = vField.w;
      vec2 p = vPszWorld.xz;
      float along = dot(p, pszDir);
      float across = dot(p, vec2(-pszDir.y, pszDir.x));
      // Rows fade to their average once they get smaller than a pixel (no moire).
      float pszFootprint = fwidth(across);
      float rows = mix(0.5, 0.5 + 0.5 * sin(across * 6.2831853 / 0.75), clamp(1.0 - pszFootprint / 0.35, 0.0, 1.0));
      float fine = mix(0.5, 0.5 + 0.5 * sin(across * 6.2831853 / 0.18 + pszNoise(p * 0.7) * 2.0), clamp(1.0 - pszFootprint / 0.09, 0.0, 1.0));
      float tram = mod(across + seed * 37.0, 18.0);
      float tracks = max(smoothstep(0.22, 0.0, abs(tram - 0.9)), smoothstep(0.22, 0.0, abs(tram - 2.7)))
        * clamp(1.0 - fwidth(across) / 0.5, 0.3, 1.0);
      float pszPatch = pszNoise(p * 0.045 + seed * 13.0) * 0.6 + pszNoise(p * 0.35) * 0.4;
      vec3 soil = mix(vec3(0.36, 0.27, 0.19), vec3(0.46, 0.37, 0.27), pszNoise(p * 0.8));
      vec3 sp; vec3 su; vec3 au; vec3 wi;
      float rowsSp = 0.0; float rowsSu = 0.0; float rowsAu = 0.0; float rowsWi = 0.0;
      if (crop < 0.5) {
        sp = vec3(0.33, 0.5, 0.2); su = vec3(0.8, 0.67, 0.36); au = vec3(0.74, 0.66, 0.47); wi = vec3(0.34, 0.42, 0.24);
        rowsSp = 0.35; rowsAu = 0.25; rowsWi = 0.55;
      } else if (crop < 1.5) {
        sp = vec3(0.95, 0.84, 0.16); su = vec3(0.5, 0.48, 0.28); au = vec3(0.4, 0.47, 0.24); wi = vec3(0.3, 0.4, 0.21);
        rowsAu = 0.4; rowsWi = 0.3;
      } else if (crop < 2.5) {
        sp = vec3(0.3, 0.45, 0.2); su = vec3(0.24, 0.42, 0.16); au = vec3(0.66, 0.58, 0.38); wi = soil * 1.05;
        rowsSp = 0.85; rowsSu = 0.45; rowsAu = 0.5; rowsWi = 0.6;
      } else if (crop < 3.5) {
        sp = soil; su = vec3(0.28, 0.44, 0.19); au = soil * 0.95; wi = soil;
        rowsSp = 0.9; rowsSu = 0.6; rowsAu = 0.9; rowsWi = 0.9;
      } else {
        sp = vec3(0.42, 0.56, 0.26); su = vec3(0.52, 0.6, 0.3); au = vec3(0.5, 0.55, 0.3); wi = vec3(0.45, 0.5, 0.32);
        // Mown swathes in summer.
        su *= 0.9 + 0.12 * step(0.5, fract(across / 3.2));
      }
      vec3 crop3 = sp * uSeason.x + su * uSeason.y + au * uSeason.z + wi * uSeason.w;
      float rowAmount = rowsSp * uSeason.x + rowsSu * uSeason.y + rowsAu * uSeason.z + rowsWi * uSeason.w;
      // Row crops show soil between the rows; dense crops only a faint texture.
      vec3 colour = mix(crop3, soil, rowAmount * (1.0 - rows) * 0.85);
      colour *= 0.9 + 0.12 * fine;
      colour *= 0.88 + 0.24 * pszPatch;
      colour = mix(colour, soil * 0.9, tracks * (crop < 3.5 ? 0.55 : 0.2));
      // Colours above are picked in sRGB; lighting works in linear space.
      diffuseColor.rgb *= pow(colour, vec3(2.2));
    }
  `);
  // Furrows and ridges of row crops and ploughland tilt the normal across the rows
  // (terrain.relief.furrows), fading out where rows get smaller than a pixel.
  const furrows = Math.max(0, Number(RELIEF.enabled ? RELIEF.furrows : 0) || 0);
  if (furrows > 0) {
    shader.fragmentShader = replace(shader.fragmentShader, "#include <normal_fragment_maps>", /* glsl */ `
    {
      vec2 pszDir = normalize(vField.yz + vec2(1e-5, 0.0));
      vec2 pszAcross = vec2(-pszDir.y, pszDir.x);
      float pszCross = dot(vPszWorld.xz, pszAcross);
      float pszCrop = floor(vField.x + 0.5);
      // Ploughland and root crops have deep ridges, maize clear rows, cereal and hay barely any.
      float pszDepth = pszCrop < 1.5 ? 0.15 : pszCrop < 2.5 ? 0.55 : pszCrop < 3.5 ? 1.0 : 0.05;
      // Dense crops in summer hide the soil.
      pszDepth *= pszCrop < 2.5 ? (uSeason.x * 0.8 + uSeason.y * 0.3 + uSeason.z * 0.7 + uSeason.w) : 1.0;
      float pszFade = clamp(1.0 - fwidth(pszCross) / 0.3, 0.0, 1.0);
      float pszSlope = cos(pszCross * 6.2831853 / 0.75) * pszDepth * pszFade * ${(furrows * 0.9).toFixed(3)};
      vec3 tilt = vec3(pszAcross.x, 0.0, pszAcross.y) * pszSlope;
      normal = normalize(normal + (viewMatrix * vec4(tilt, 0.0)).xyz);
    }
    `);
  }
  addSnow(shader, 1);
}

/**
 * One material for everything a building is made of (see buildingStyle.js). Per-vertex
 * attributes pick the surface and its look, so a tile's buildings draw in two calls:
 *   surface      = (kind, trim colour | roof covering, ornament, window layout)
 *   facade       = (metres along the wall, wall length, building seed, flags)
 *   windowParams = (window spacing, width, height, eave height)
 *   accent       = (accent colour, storey height)
 *   uv           = metres (walls: along the wall and up from the floor; roofs: along the eave, down the slope)
 * Wall flags: material (0–7) + 8 windows + 16 door wall + 32 flipped tangent + 64 attic window
 * + 128 shop fronts + 256 gate.
 *
 * Walls get bricks, boards, panels or cladding, string courses and quoins, window frames with
 * mullions and sills, and rooms behind the glass (interior mapping: walls, floor, furniture,
 * curtains and blinds) that light up at night. Small patterns fade to their average with
 * distance instead of shimmering, and the room work is skipped where a window is a few pixels.
 */
const BUILDING_HEAD = /* glsl */ `
  // Packed per-wall constants (varyings are what this shader pays most for on integrated GPUs):
  // vPszA = (kind + 8 sub + 64 ornament + 512 window layout, flags, wall length, seed),
  // vPszB = (uv, eave height, storey height), vPszC = (window spacing, width, height, accent).
  varying vec4 vPszA;
  varying vec4 vPszB;
  varying vec4 vPszC;
  #ifdef USE_MAP
    uniform mat3 mapTransform;
  #endif
  uniform sampler2D uRoofMap;
  uniform sampler2D uRoofNormal;
  uniform sampler2D uRoofRough;
  uniform vec2 uRoofRepeat;

  vec3 pszLin(vec3 c) { return pow(c, vec3(2.2)); }
  /** Sin-free hash and value noise (much cheaper than pszHash/pszNoise on integrated GPUs). */
  float pszFastHash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float pszFastNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(pszFastHash(i), pszFastHash(i + vec2(1.0, 0.0)), u.x),
      mix(pszFastHash(i + vec2(0.0, 1.0)), pszFastHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  /** Signed distance from x to the nearest multiple of period. */
  float pszGrid(float x, float period) { return (fract(x / period + 0.5) - 0.5) * period; }
  /** Anti-aliased box: coverage of |d| < halfSize with edges px wide. */
  float pszBox(vec2 d, vec2 halfSize, float px) {
    vec2 c = clamp((halfSize - abs(d)) / px + 0.5, 0.0, 1.0);
    return c.x * c.y;
  }
  /** Anti-aliased thin line at distance d, thinning out (not widening) when far. */
  float pszLine(float d, float halfWidth, float px) {
    return clamp((halfWidth - abs(d)) / px + 0.5, 0.0, 1.0) * min(1.0, 2.0 * halfWidth / px + 0.15);
  }
  /** Window outline: a rectangle, or with a round top (arched). */
  float pszWindowShape(vec2 d, vec2 halfSize, bool arched, float px) {
    if (arched) {
      float spring = halfSize.y - halfSize.x;
      if (d.y > spring) {
        float disc = clamp((halfSize.x - length(vec2(d.x, d.y - spring))) / px + 0.5, 0.0, 1.0);
        return disc;
      }
    }
    return pszBox(d, halfSize, px);
  }
  vec3 pszTrimColor(float i) {
    vec3 c = i < 0.5 ? vec3(0.93, 0.93, 0.9) : i < 1.5 ? vec3(0.9, 0.86, 0.76) : i < 2.5 ? vec3(0.36, 0.24, 0.15)
      : i < 3.5 ? vec3(0.22, 0.23, 0.24) : i < 4.5 ? vec3(0.2, 0.32, 0.25) : i < 5.5 ? vec3(0.66, 0.68, 0.69)
      : vec3(0.6, 0.4, 0.2);
    return pszLin(c);
  }
  vec3 pszRoomPaint(float h) {
    float k = floor(h * 8.0);
    vec3 c = k < 1.0 ? vec3(0.92, 0.9, 0.84) : k < 2.0 ? vec3(0.86, 0.82, 0.7) : k < 3.0 ? vec3(0.78, 0.84, 0.86)
      : k < 4.0 ? vec3(0.9, 0.82, 0.76) : k < 5.0 ? vec3(0.8, 0.85, 0.74) : k < 6.0 ? vec3(0.95, 0.95, 0.93)
      : k < 7.0 ? vec3(0.86, 0.78, 0.82) : vec3(0.75, 0.72, 0.68);
    return pszLin(c);
  }
  vec3 pszFurniture(float h) {
    float k = floor(h * 5.0);
    vec3 c = k < 1.0 ? vec3(0.35, 0.24, 0.16) : k < 2.0 ? vec3(0.55, 0.42, 0.3) : k < 3.0 ? vec3(0.28, 0.3, 0.34)
      : k < 4.0 ? vec3(0.62, 0.6, 0.56) : vec3(0.45, 0.25, 0.22);
    return pszLin(c);
  }
  vec3 pszFabric(float h) {
    float k = floor(h * 6.0);
    vec3 c = k < 1.0 ? vec3(0.92, 0.9, 0.84) : k < 2.0 ? vec3(0.85, 0.78, 0.62) : k < 3.0 ? vec3(0.62, 0.3, 0.26)
      : k < 4.0 ? vec3(0.4, 0.5, 0.62) : k < 5.0 ? vec3(0.55, 0.6, 0.45) : vec3(0.8, 0.8, 0.8);
    return pszLin(c);
  }
  /**
   * Interior mapping: the room behind a window as a box (width, height, depth). o is the point
   * on the glass in room space (x across, y up from the floor, z = 0), d the view ray (z into
   * the room). Returns the colour seen and the hit depth (0 at the glass, 1 at the back wall).
   */
  vec3 pszInterior(vec3 o, vec3 d, vec3 room, float rnd, out float depth01) {
    d.x = abs(d.x) < 1e-4 ? 1e-4 : d.x;
    d.y = abs(d.y) < 1e-4 ? 1e-4 : d.y;
    float tx = ((d.x > 0.0 ? 0.5 : -0.5) * room.x - o.x) / d.x;
    float ty = ((d.y > 0.0 ? room.y : 0.0) - o.y) / d.y;
    float tz = room.z / d.z;
    float tm = min(min(tx, ty), tz);
    vec3 h = o + d * tm;
    vec3 paint = pszRoomPaint(rnd);
    vec3 c;
    if (tm == tz) {
      c = paint;
      float fx = (fract(rnd * 3.17) - 0.5) * room.x * 0.4;
      float fw = room.x * (0.16 + 0.18 * fract(rnd * 7.13));
      if (abs(h.x - fx) < fw && h.y < 0.5 + fract(rnd * 5.71) * 0.55) c = pszFurniture(fract(rnd * 2.31));
      else if (abs(h.x - fx) < fw * 0.45 && abs(h.y - 1.65) < 0.28) c = pszFurniture(fract(rnd * 9.7)) * 1.4;
    } else if (tm == tx) {
      c = paint * 0.8;
      if (fract(rnd * 5.3) > 0.45 && h.z > room.z * 0.35 && h.z < room.z * 0.75 && h.y < 1.95) c = pszFurniture(fract(rnd * 11.3));
    } else if (d.y < 0.0) {
      float plank = floor(h.x / 0.16 + rnd * 7.0);
      c = fract(rnd * 13.1) > 0.7 ? pszLin(vec3(0.42, 0.4, 0.38)) :
        pszLin(mix(vec3(0.38, 0.25, 0.15), vec3(0.55, 0.4, 0.26), pszFastHash(vec2(plank, rnd))));
    } else {
      c = pszLin(vec3(0.88, 0.87, 0.84));
      // A ceiling lamp.
      if (length(h.xz - vec2(0.0, room.z * 0.5)) < 0.18) c = pszLin(vec3(1.0, 0.97, 0.9)) * 1.3;
    }
    depth01 = clamp(h.z / room.z, 0.0, 1.0);
    return c;
  }
`;

function building(shader, material) {
  bindUniforms(shader, {
    uRoofMap: { value: material.userData.shaderTextures?.uRoofMap ?? WHITE_TEXTURE },
    uRoofNormal: { value: material.userData.shaderTextures?.uRoofNormal ?? FLAT_NORMAL_TEXTURE },
    uRoofRough: { value: material.userData.shaderTextures?.uRoofRough ?? WHITE_TEXTURE },
    uRoofRepeat: { value: material.userData.shaderTextures?.uRoofMap?.repeat ?? new THREE.Vector2(0.5, 0.5) },
  });
  addWorldPosition(shader);
  shader.vertexShader = /* glsl */ `
    attribute vec4 surface;
    attribute vec4 facade;
    attribute vec4 windowParams;
    attribute vec4 accent;
    varying vec4 vPszA;
    varying vec4 vPszB;
    varying vec4 vPszC;
  ` + replace(shader.vertexShader, "#include <begin_vertex>", /* glsl */ `
    vec4 pszCode = floor(surface + 0.5);
    vPszA = vec4(pszCode.x + 8.0 * pszCode.y + 64.0 * pszCode.z + 512.0 * pszCode.w, floor(facade.w + 0.5), facade.y, facade.z);
    vPszB = vec4(uv, windowParams.w, accent.w);
    // Accent colour in 6 bits a channel, square-root encoded (finer steps in the darks).
    vec3 pszQ = floor(sqrt(clamp(accent.rgb, 0.0, 1.0)) * 63.0 + 0.5);
    vPszC = vec4(windowParams.xyz, pszQ.r + 64.0 * pszQ.g + 4096.0 * pszQ.b);
  `);
  shader.fragmentShader = shader.fragmentShader.replace("void main() {", BUILDING_HEAD + "\nvoid main() {");

  // Textures per surface: plaster on walls and plinths, roof tiles on tiled roofs, none on the
  // rest. The branch is constant per triangle, so implicit derivatives only differ on the few
  // quads that straddle two surfaces (explicit gradients cost far more on integrated GPUs).
  shader.fragmentShader = shader.fragmentShader.replace("#include <map_fragment>", /* glsl */ `
    vec2 vPszUv = vPszB.xy;
    float pszCode = floor(vPszA.x + 0.5);
    float pszKind = mod(pszCode, 8.0);
    float pszSub = mod(floor(pszCode / 8.0), 8.0);
    vec2 pszRoofUv = vPszUv * uRoofRepeat;
    #ifdef USE_MAP
      vec2 pszWallUv = (mapTransform * vec3(vPszUv, 1.0)).xy;
    #else
      vec2 pszWallUv = vPszUv * 0.25;
    #endif
    vec2 pszPx2 = fwidth(vPszUv);
    float pszPx = max(max(pszPx2.x, pszPx2.y), 1e-4);
    bool pszTextured = pszKind < 2.5 && !(pszKind > 0.5 && pszKind < 1.5 && pszSub > 0.5);
    float pszGlass = 0.0;
    float pszRoughness = -1.0;
    float pszMetalness = 0.0;
    float pszNormalScale = 1.0;
    vec3 pszEmissive = vec3(0.0);
    float pszTexTone = 1.0;
    if (pszKind > 0.5 && pszKind < 1.5) {
      if (pszSub < 0.5) diffuseColor *= texture2D(uRoofMap, pszRoofUv);
    } else if (pszKind < 2.5) {
      #ifdef USE_MAP
        vec4 pszTexel = texture2D(map, pszWallUv);
        diffuseColor *= pszTexel;
        pszTexTone = dot(pszTexel.rgb, vec3(0.333));
      #endif
    }
  `);

  shader.fragmentShader = replace(shader.fragmentShader, "#include <color_fragment>", /* glsl */ `
    if (pszKind < 0.5) {
      // ---------------------------------------------------------------- walls and gables
      float t = vPszUv.x;
      float y = vPszUv.y;
      float len = vPszA.z;
      // Integer per building, but interpolation jitters it by an ulp from pixel to pixel: round it,
      // or every hash of it (room, curtains, lit or not) flips between neighbouring pixels.
      float seed = floor(vPszA.w + 0.5);
      float flags = floor(vPszA.y + 0.5);
      float wallMaterial = mod(flags, 8.0);
      bool hasWindows = mod(floor(flags / 8.0), 2.0) > 0.5;
      bool doorWall = mod(floor(flags / 16.0), 2.0) > 0.5;
      float flipT = mod(floor(flags / 32.0), 2.0) > 0.5 ? -1.0 : 1.0;
      bool attic = mod(floor(flags / 64.0), 2.0) > 0.5;
      bool shopfront = mod(floor(flags / 128.0), 2.0) > 0.5;
      bool gate = mod(floor(flags / 256.0), 2.0) > 0.5;
      float trimIndex = pszSub;
      float ornament = mod(floor(pszCode / 64.0), 8.0);
      float winLayout = floor(pszCode / 512.0);
      float eave = vPszB.z;
      float storeyH = max(vPszB.w, 2.4);
      float accentCode = floor(vPszC.w + 0.5);
      vec3 accentQ = vec3(mod(accentCode, 64.0), mod(floor(accentCode / 64.0), 64.0), floor(accentCode / 4096.0)) / 63.0;
      vec3 accentC = accentQ * accentQ * pszTexTone;
      vec3 base = diffuseColor.rgb;
      float px = pszPx;
      float fine = 1.0 - smoothstep(0.012, 0.035, px);
      float near = 1.0 - smoothstep(0.04, 0.12, px);
      vec3 wall = base;
      pszNormalScale = 0.8;

      if (wallMaterial > 0.5 && wallMaterial < 1.5) {
        // Brick in stretcher bond.
        float course = 0.075;
        float row = floor(y / course);
        float bx = t / 0.25 + mod(row, 2.0) * 0.5;
        vec2 f = vec2(fract(bx), fract(y / course));
        float mortar = max(pszLine(min(f.x, 1.0 - f.x) * 0.25, 0.006, px), pszLine(min(f.y, 1.0 - f.y) * course, 0.006, px));
        float h = pszFastHash(vec2(floor(bx), row) + seed);
        float tone = 0.8 + h * 0.32 - step(0.93, h) * 0.22;
        vec3 mortarC = pszLin(vec3(0.7, 0.67, 0.62));
        vec3 pattern = mix(base * tone, mortarC, mortar);
        wall = mix(mix(base * 0.97, mortarC, 0.16), pattern, fine);
        pszNormalScale = 0.3;
      } else if (wallMaterial > 1.5 && wallMaterial < 2.5) {
        // Vertical boards.
        float board = floor(t / 0.16);
        float gap = pszLine(pszGrid(t, 0.16), 0.008, px);
        float grain = pszFastNoise(vec2(t * 30.0, y * 1.5 + board * 3.1));
        vec3 boards = base * (0.85 + 0.25 * pszFastHash(vec2(board, seed))) * (0.93 + 0.12 * grain);
        wall = mix(base * 0.96, boards * (1.0 - gap * 0.5), fine);
        pszNormalScale = 0.2;
      } else if (wallMaterial > 2.5 && wallMaterial < 3.5) {
        // Prefabricated panels: joints every 3 m and per storey.
        float joint = max(pszLine(pszGrid(t, 3.0), 0.012, px),
          pszLine(pszGrid(y - 0.2, storeyH), 0.012, px));
        wall = base * (1.0 - joint * 0.35 * near);
        pszNormalScale = 0.5;
      } else if (wallMaterial > 3.5) {
        // Trapezoidal sheet cladding: a rib every 0.25 m.
        float r = fract(t / 0.25);
        float rib = smoothstep(0.0, 0.08, r) * (1.0 - smoothstep(0.38, 0.46, r));
        wall = base * mix(0.97, mix(0.84, 1.06, rib), fine);
        pszRoughness = 0.55;
        pszMetalness = 0.25;
        pszNormalScale = 0.1;
      }

      // Weathering: large blotches, splash grime near the ground, darker under the eaves.
      float plaster = wallMaterial < 0.5 || wallMaterial > 2.5 && wallMaterial < 3.5 ? 1.0 : 0.4;
      wall *= 1.0 + (pszFastNoise(vec2(t * 0.31 + seed, y * 0.45)) - 0.5) * 0.12 * plaster;
      float plinthTop = 0.45 + fract(seed * 0.173) * 0.35;
      wall *= mix(0.84, 1.0, smoothstep(plinthTop, plinthTop + 1.3, y));
      if (y < eave) wall *= mix(1.0, 0.86, smoothstep(eave - 0.7, eave, y) * (1.0 - step(0.5, ornament) * step(ornament, 1.5)));

      // Window grid (shared with the balconies built in world.js).
      float count = max(1.0, floor((len - 1.0) / max(vPszC.x, 0.5)));
      float cellW = len / count;
      float column = clamp(floor(t / cellW), 0.0, count - 1.0);
      float floors = max(1.0, floor((eave + 0.3) / storeyH));
      float storey = clamp(floor(y / storeyH), 0.0, floors - 1.0);
      float floorLine = y - floor(y / storeyH) * storeyH;

      // Facade ornament.
      if (ornament > 0.5 && ornament < 1.5 && y < eave + 0.01) {
        float level = floor(y / storeyH);
        float band = level >= 1.0 ? pszBox(vec2(0.0, floorLine - 0.15), vec2(1.0, 0.15), px) : 0.0;
        float bandShadow = level >= 1.0 ? pszLine(floorLine - 0.015, 0.02, px) : 0.0;
        float cornice = clamp((y - (eave - 0.65)) / px + 0.5, 0.0, 1.0);
        float corniceShadow = pszLine(y - (eave - 0.66), 0.025, px) + pszLine(y - (eave - 0.38), 0.02, px);
        float edge = min(t, len - t);
        float block = floor(y / 0.36);
        float quoin = clamp(((mod(block, 2.0) < 0.5 ? 0.6 : 0.42) - edge) / px + 0.5, 0.0, 1.0) * step(plinthTop, y);
        float quoinJoint = pszLine(pszGrid(y, 0.36), 0.012, px) * quoin;
        float rustication = level < 0.5 && y > plinthTop ? pszLine(pszGrid(y, 0.42), 0.012, px) : 0.0;
        wall = mix(wall, accentC, max(max(band, cornice), quoin));
        wall *= 1.0 - 0.4 * clamp(bandShadow + corniceShadow + quoinJoint + rustication, 0.0, 1.0) * near;
      } else if (ornament > 1.5 && ornament < 2.5) {
        // Stairwell stripes: every third window column in the accent colour.
        float stripe = mod(column, 3.0) < 0.5 && count > 3.0 ? 1.0 : 0.0;
        wall = mix(wall, accentC, stripe * step(plinthTop, y) * step(y, eave));
      } else if (ornament > 2.5 && ornament < 3.5) {
        // Coloured bands under the windows.
        float spandrel = pszBox(vec2(0.0, floorLine - 0.5), vec2(1.0, 0.38), px) * step(storeyH, y) * step(y, eave - 0.3);
        wall = mix(wall, accentC, spandrel);
      } else if (ornament > 3.5) {
        float corner = clamp((1.8 - min(t, len - t)) / px + 0.5, 0.0, 1.0) * step(plinthTop, y) * step(y, eave);
        wall = mix(wall, accentC, corner);
      }

      // Plinth: darker stone below plinthTop, with a drip edge above.
      float plinth = 1.0 - clamp((y - plinthTop) / px + 0.5, 0.0, 1.0);
      vec3 plinthC = base * 0.55 + pszLin(vec3(0.12));
      wall = mix(wall, plinthC, plinth);
      wall *= 1.0 - 0.3 * pszLine(y - plinthTop - 0.02, 0.02, px) * near;

      // ------------------------------------------------------------------- windows
      vec3 trim = pszTrimColor(trimIndex);
      float frame = 0.0;
      vec3 glassColor = vec3(0.0);
      vec3 glassLight = vec3(0.0);
      if (hasWindows && len > 2.2) {
        float center = (column + 0.5) * cellW;
        float w = min(vPszC.y, cellW - 0.5);
        float h = vPszC.z;
        float midY = storey * storeyH + 0.9 + h * 0.5;
        bool arched = winLayout > 3.5 && winLayout < 4.5;
        bool ribbon = winLayout > 2.5 && winLayout < 3.5;
        bool shopBay = shopfront && storey < 0.5 && y < storeyH;
        bool show = midY + h * 0.5 < eave - 0.2;
        if (arched) {
          midY = max(eave * 0.5, h * 0.5 + 1.0);
          show = midY + h * 0.5 < eave - 0.3;
        }
        if (ribbon) {
          center = len * 0.5;
          w = len - 2.0;
          midY = eave - 0.7 - h * 0.5;
          show = eave > 3.6;
        }
        if (shopBay) {
          w = cellW - 0.55;
          h = storeyH - 1.3;
          midY = 0.55 + h * 0.5;
          show = true;
        }
        if (attic && y > eave) {
          center = len * 0.5;
          w = min(0.9, len * 0.2);
          h = 1.0;
          midY = eave + 0.25 + h * 0.5;
          show = true;
        }
        if (doorWall && storey < 0.5 && abs(center / len - 0.5) < 0.18 && !shopBay && y < storeyH) show = false;
        if (gate && abs(t - len * 0.5) < min(2.6, len * 0.2) + 0.4) show = false;
        vec2 d = vec2(t - center, y - midY);
        vec2 halfSize = vec2(w, h) * 0.5;
        float fw = shopBay ? 0.06 : 0.07;
        // Only pixels near a window (frame, surround, cap, sill and streaks) do the window work.
        show = show && abs(d.x) < halfSize.x + 0.3 + px && d.y < halfSize.y + 0.42 + px && d.y > -halfSize.y - 1.0 - px;
        if (show) {
          float outer = pszWindowShape(d, halfSize, arched, px);
          float inner = pszWindowShape(d, halfSize - fw, arched, px);
          // Glazing bars by window layout.
          float bars = 0.0;
          if (ribbon) {
            bars = pszLine(pszGrid(d.x, 1.5), 0.04, px);
          } else if (shopBay) {
            bars = pszLine(d.y - halfSize.y + 0.45, 0.03, px);
          } else if (arched) {
            bars = max(pszLine(d.x, 0.035, px), max(
              pszLine(pszGrid(d.x + d.y, 0.32) * 0.707, 0.008, px),
              pszLine(pszGrid(d.x - d.y, 0.32) * 0.707, 0.008, px)));
          } else if (winLayout > 1.5) {
            bars = pszLine(d.x + halfSize.x * 0.33, 0.035, px);
          } else if (winLayout > 0.5) {
            bars = max(max(pszLine(d.x, 0.035, px), pszLine(d.y - halfSize.y * 0.45, 0.035, px)),
              pszLine(d.y + halfSize.y * 0.2, 0.015, px));
          } else {
            bars = max(pszLine(d.x, 0.035, px), pszLine(d.y - halfSize.y * 0.42, 0.035, px));
          }
          pszGlass = inner * (1.0 - bars * near);
          frame = outer - pszGlass;

          // Around the window: stucco surround and cornice cap, brick lintel or a plain reveal.
          vec2 outerHalf = halfSize + 0.15;
          float rim = pszWindowShape(d, outerHalf, arched, px) - outer;
          if (ornament > 0.5 && ornament < 1.5 && !shopBay) {
            float cap = pszBox(vec2(d.x, d.y - outerHalf.y - 0.12), vec2(outerHalf.x + 0.12, 0.1), px);
            float capShadow = pszLine(d.y - outerHalf.y - 0.015, 0.02, px) * step(abs(d.x), outerHalf.x + 0.12);
            wall = mix(wall, accentC, max(rim, cap));
            wall *= 1.0 - 0.45 * capShadow * near;
          } else if (wallMaterial > 0.5 && wallMaterial < 1.5 && !arched) {
            float lintel = pszBox(vec2(d.x, d.y - halfSize.y - 0.13), vec2(halfSize.x + 0.12, 0.12), px);
            float soldier = pszLine(pszGrid(d.x, 0.085), 0.006, px) * fine;
            wall = mix(wall, mix(base * (0.85 + 0.2 * pszFastHash(vec2(floor(d.x / 0.085), seed))), pszLin(vec3(0.7, 0.67, 0.62)), soldier), lintel);
          } else {
            wall *= 1.0 - 0.18 * rim;
          }
          // Sill and rain streaks below it.
          float sill = pszBox(vec2(d.x, d.y + halfSize.y + 0.04), vec2(halfSize.x + 0.08, 0.04), px);
          if (!shopBay && !ribbon) {
            wall = mix(wall, wallMaterial > 0.5 && wallMaterial < 1.5 ? pszLin(vec3(0.6, 0.58, 0.55)) : pszLin(vec3(0.82, 0.8, 0.76)), sill);
            float below = -halfSize.y - d.y;
            if (below > 0.08 && below < 0.95 && abs(d.x) < halfSize.x && plaster > 0.5) {
              wall *= 1.0 - 0.1 * (1.0 - below / 0.95) * pszFastNoise(vec2(t * 9.0, seed));
            }
          }

          if (pszGlass > 0.001) {
            float rnd = pszFastHash(vec2(column + seed * 0.37, storey + seed * 1.3 + (attic && y > eave ? 7.0 : 0.0)));
            float litChance = shopBay ? 0.85 : ribbon ? 0.25 : 0.42;
            float lit = step(rnd, litChance);
            vec3 lamp = mix(vec3(1.0, 0.72, 0.42), vec3(0.95, 0.95, 1.0), step(0.8, fract(rnd * 17.3)));
            if (shopBay) lamp = vec3(1.0, 0.92, 0.8);
            vec3 room;
            float depth01 = 0.5;
            if (px < 0.06) {
              vec3 n = inverseTransformDirection(normalize(vNormal), viewMatrix);
              vec3 tangent = normalize(vec3(-n.z, 0.0, n.x)) * flipT;
              vec3 view = normalize(vPszWorld - cameraPosition);
              vec3 dir = vec3(dot(view, tangent), view.y, max(-dot(view, n), 0.05));
              float floorY = (attic && y > eave) ? eave + 0.1 : arched || ribbon ? 0.1 : storey * storeyH + 0.12;
              float roomH = arched || ribbon ? max(eave - 0.3, 3.0) : (attic && y > eave) ? 2.4 : storeyH - 0.3;
              vec3 box = vec3(ribbon ? 9.0 : clamp(cellW, 2.4, 6.0), roomH, ribbon || arched ? 14.0 : 3.2 + 2.0 * fract(rnd * 13.0));
              room = pszInterior(vec3(d.x, y - floorY, 0.0), dir, box, rnd, depth01);
              if (ribbon || arched) room = mix(room, pszLin(vec3(0.3, 0.31, 0.32)), 0.6);
              room *= mix(1.0, 0.5, depth01);
            } else {
              room = pszRoomPaint(rnd) * 0.55;
            }
            // Curtains and blinds, on the glass (no parallax).
            vec2 g = vec2(d.x / max(halfSize.x, 0.01), (d.y + halfSize.y) / max(2.0 * halfSize.y, 0.01));
            float curtain = 0.0;
            float blind = 0.0;
            if (!shopBay && !ribbon) {
              float cw = 0.15 + 0.3 * fract(rnd * 3.1);
              curtain = fract(rnd * 5.9) < 0.45 ? smoothstep(1.0 - cw - 0.03, 1.0 - cw, abs(g.x)) : 0.0;
              float drop = fract(rnd * 7.7);
              drop = fract(rnd * 2.9) < 0.4 ? drop * drop * 0.8 : 0.0;
              blind = smoothstep(1.0 - drop - 0.01, 1.0 - drop, g.y) * step(0.001, drop);
            }
            vec3 fabric = pszFabric(fract(rnd * 23.0)) * (0.88 + 0.12 * sin(t * 45.0) * fine);
            vec3 slats = pszLin(vec3(0.86, 0.85, 0.8)) * (1.0 - 0.25 * pszLine(pszGrid(y, 0.05), 0.006, px) * fine);
            float cover = max(curtain, blind);
            vec3 coverC = blind > curtain ? slats : fabric;
            // By day the room is dim behind the glass; at night lit rooms glow (through fabric too).
            glassColor = mix(room * 0.22, coverC * 0.5, cover);
            glassLight = lit * uNight * lamp * mix(room * (shopBay ? 0.95 : 0.6), coverC * 0.32, cover);
          }
        }
      }

      // Industrial gate on the door wall: a sectional door with horizontal panels.
      if (gate) {
        float gw = min(2.6, len * 0.2);
        float gh = min(4.2, eave - 0.8);
        float gateCover = pszBox(vec2(t - len * 0.5, y - gh * 0.5), vec2(gw, gh * 0.5), px);
        float groove = pszLine(pszGrid(y, 0.55), 0.012, px) * near;
        vec3 gateC = mix(trim, pszLin(vec3(0.55, 0.58, 0.62)), 0.5) * (1.0 - 0.35 * groove);
        wall = mix(wall, gateC, gateCover);
        pszGlass *= 1.0 - gateCover;
        frame *= 1.0 - gateCover;
      }

      wall = mix(wall, trim, frame);
      diffuseColor.rgb = mix(wall, glassColor, pszGlass);
      pszEmissive = glassLight * pszGlass;
      pszRoughness = mix(pszRoughness, 0.45, frame * step(0.0, pszRoughness));
      if (pszRoughness < 0.0 && frame > 0.5) pszRoughness = 0.45;
    } else if (pszKind < 1.5) {
      // ---------------------------------------------------------------------- roofs
      vec2 r = vPszUv;
      float seed = pszFastHash(floor(vPszWorld.xz / 40.0));
      if (pszSub < 0.5) {
        // Tiles: course-to-course variation, moss and soot streaks.
        float course = pszFastHash(floor(r * vec2(3.2, 2.6)) + seed);
        diffuseColor.rgb *= mix(1.0, 0.9 + 0.2 * course, 1.0 - smoothstep(0.02, 0.06, pszPx));
        float moss = smoothstep(0.62, 0.92, pszFastNoise(vPszWorld.xz * 0.22 + seed * 9.0));
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.78, 0.92, 0.66), moss * 0.55);
      } else if (pszSub < 1.5) {
        float seam = pszLine(pszGrid(r.x, 0.55), 0.025, pszPx);
        diffuseColor.rgb *= 0.92 + 0.12 * seam;
        pszRoughness = 0.42;
        pszMetalness = 0.55;
        pszNormalScale = 0.0;
      } else {
        // Membrane or gravel: overlapping strips and blotches.
        float strip = pszLine(pszGrid(r.y, 1.0), 0.02, pszPx);
        float blotch = pszFastNoise(vPszWorld.xz * 0.3) * 0.6 + pszFastNoise(vPszWorld.xz * 2.1) * 0.4;
        float grit = pszSub > 2.5 ? pszFastHash(floor(vPszWorld.xz * 18.0)) * (1.0 - smoothstep(0.02, 0.06, pszPx)) : 0.5;
        diffuseColor.rgb *= (0.86 + 0.2 * blotch) * (0.9 + 0.2 * grit) * (1.0 - 0.18 * strip * (pszSub > 2.5 ? 0.0 : 1.0));
        pszRoughness = 0.92;
        pszNormalScale = 0.0;
      }
      // Rain darkens and glosses roofs.
      diffuseColor.rgb *= mix(1.0, 0.72, uWetness);
      if (uWetness > 0.0) pszRoughness = mix(pszRoughness < 0.0 ? 0.8 : pszRoughness, 0.25, uWetness);
    } else if (pszKind < 2.5) {
      // Plinth below a levelled building: stone blocks.
      vec2 s = vPszUv;
      float rowS = floor(s.y / 0.32);
      float joint = max(pszLine(pszGrid(s.y, 0.32), 0.01, pszPx),
        pszLine(pszGrid(s.x + mod(rowS, 2.0) * 0.3, 0.6), 0.01, pszPx));
      diffuseColor.rgb *= (0.9 + 0.2 * pszFastHash(vec2(floor(s.x / 0.6 + mod(rowS, 2.0) * 0.5), rowS))) * (1.0 - 0.3 * joint);
      pszNormalScale = 0.6;
    } else if (pszKind < 3.5) {
      pszRoughness = 0.78;
    } else if (pszKind < 4.5) {
      // Solar modules (uv in metres): 1 × 1.7 m modules of 6 × 10 cells in silver frames.
      float moduleFrame = max(pszLine(pszGrid(vPszUv.x, 1.02), 0.025, pszPx), pszLine(pszGrid(vPszUv.y, 1.72), 0.025, pszPx));
      float cellLine = max(pszLine(pszGrid(vPszUv.x, 0.17), 0.004, pszPx), pszLine(pszGrid(vPszUv.y, 0.172), 0.004, pszPx));
      vec3 cells = mix(pszLin(vec3(0.07, 0.09, 0.16)), pszLin(vec3(0.24, 0.27, 0.33)), cellLine * 0.6);
      diffuseColor.rgb = mix(cells, pszLin(vec3(0.72, 0.74, 0.76)), moduleFrame);
      pszRoughness = mix(0.18, 0.4, moduleFrame);
      pszMetalness = mix(0.3, 0.8, moduleFrame);
    } else if (pszKind < 5.5) {
      // Door leaf (box UVs 0–1): frame, two panels and a small glazed top.
      vec2 u = vPszUv;
      vec2 px2 = max(fwidth(u), vec2(1e-4));
      float doorPx = max(px2.x, px2.y);
      float glassPane = pszBox(vec2(u.x - 0.5, u.y - 0.78), vec2(0.22, 0.1), doorPx);
      float panelLines = clamp(
        pszBox(vec2(u.x - 0.5, u.y - 0.35), vec2(0.3, 0.2), doorPx) - pszBox(vec2(u.x - 0.5, u.y - 0.35), vec2(0.28, 0.18), doorPx), 0.0, 1.0);
      float handle = pszBox(vec2(u.x - 0.84, u.y - 0.47), vec2(0.025, 0.012), doorPx);
      float edge = 1.0 - pszBox(vec2(u.x - 0.5, u.y - 0.5), vec2(0.45, 0.47), doorPx);
      diffuseColor.rgb *= 1.0 - 0.3 * max(panelLines, edge);
      diffuseColor.rgb = mix(diffuseColor.rgb, pszLin(vec3(0.08, 0.1, 0.12)), glassPane);
      diffuseColor.rgb = mix(diffuseColor.rgb, pszLin(vec3(0.8, 0.78, 0.7)), handle);
      pszRoughness = mix(mix(0.5, 0.08, glassPane), 0.3, handle);
      pszMetalness = handle * 0.9;
      pszEmissive = uNight * glassPane * pszLin(vec3(1.0, 0.75, 0.45)) * 0.4;
    } else {
      // Striped awning.
      float stripe = step(0.5, fract(vPszUv.x * 7.0));
      diffuseColor.rgb = mix(diffuseColor.rgb, pszLin(vec3(0.92, 0.9, 0.85)), stripe * 0.85);
      pszRoughness = 0.85;
    }
  `);

  shader.fragmentShader = shader.fragmentShader.replace("#include <roughnessmap_fragment>", /* glsl */ `
    float roughnessFactor = roughness;
    #ifdef USE_ROUGHNESSMAP
      if (pszKind > 0.5 && pszKind < 1.5) {
        if (pszSub < 0.5) roughnessFactor *= texture2D(uRoofRough, pszRoofUv).g;
      } else if (pszKind < 2.5) {
        roughnessFactor *= texture2D(roughnessMap, pszWallUv).g;
      }
    #endif
    if (pszRoughness >= 0.0) roughnessFactor = pszRoughness;
    roughnessFactor = mix(roughnessFactor, 0.04, pszGlass);
  `);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <metalnessmap_fragment>",
    "metalnessFactor = mix(pszMetalness, 0.0, pszGlass);");
  shader.fragmentShader = shader.fragmentShader.replace("#include <normal_fragment_maps>", /* glsl */ `
    #ifdef USE_NORMALMAP_TANGENTSPACE
    {
      vec3 pszN = vec3(0.0, 0.0, 1.0);
      vec2 pszNUv = pszWallUv;
      if (pszKind > 0.5 && pszKind < 1.5) {
        pszNUv = pszRoofUv;
        if (pszSub < 0.5) pszN = texture2D(uRoofNormal, pszRoofUv).xyz * 2.0 - 1.0;
      } else if (pszKind < 2.5) {
        pszN = texture2D(normalMap, pszWallUv).xyz * 2.0 - 1.0;
      }
      pszN.xy *= normalScale * pszNormalScale * (1.0 - pszGlass);
      mat3 pszTbn = getTangentFrame(-vViewPosition, normal, pszNUv);
      normal = normalize(pszTbn * pszN);
    }
    #endif
  `);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <emissivemap_fragment>",
    "totalEmissiveRadiance += pszEmissive;");
  addSnow(shader, 0.95);
}

/** Street lamps glow faintly by day and brightly (into the bloom) at night. */
function lamp(shader) {
  bindUniforms(shader);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <emissivemap_fragment>",
    "totalEmissiveRadiance *= mix(0.2, 5.0, uNight);");
}

/** Additive pool of lamp light on the ground, visible only at night. */
function lightPool(shader) {
  bindUniforms(shader);
  // The pool geometry is a unit quad on the XZ plane, so local XZ doubles as the radius.
  shader.vertexShader = "varying vec2 vPool;\n" +
    replace(shader.vertexShader, "#include <begin_vertex>", "vPool = position.xz;");
  shader.fragmentShader = "varying vec2 vPool;\n" + replace(shader.fragmentShader, "#include <color_fragment>", /* glsl */ `
    float pszR = length(vPool) * 2.0;
    float pszFall = 1.0 - smoothstep(0.0, 1.0, pszR);
    diffuseColor.rgb *= pszFall * pszFall * uNight * 0.45;
  `);
}

/** Tree sway: bending grows with height; phase per instance. Shared by colour and shadow passes. */
const TREE_SWAY = /* glsl */ `
    #ifdef USE_INSTANCING
      vec3 pszInstance = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
    #else
      vec3 pszInstance = vec3(0.0);
    #endif
    float pszHeight = max(transformed.y - 0.8, 0.0);
    float pszPhase = dot(pszInstance.xz, vec2(0.11, 0.07));
    vec2 pszSway = vec2(sin(uTime * 1.4 + pszPhase), cos(uTime * 1.1 + pszPhase * 1.7) * 0.6);
    pszSway += vec2(sin(uTime * 3.7 + pszPhase * 3.0), cos(uTime * 4.3 + pszPhase * 2.0)) * 0.25;
    transformed.xz += pszSway * uWind * 0.0045 * pszHeight * pszHeight;
`;

/** Wind sway for GLB trees (bending grows with height) plus the far LOD dither fade. */
function treeWind(shader, material) {
  bindUniforms(shader);
  addFoliageSeason(shader, material.userData.shaderParams?.deciduous ? 1 : 0);
  shader.vertexShader = replace(shader.vertexShader, "#include <begin_vertex>", TREE_SWAY);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <clipping_planes_fragment>", /* glsl */ `
    if (length(vViewPosition) > mix(uLodFadeStart, uLodFadeEnd, pszDither())) discard;
  `);
}

/** Shadow-map depth of swaying trees (customDepthMaterial), so shadows move with the crowns. */
function treeWindDepth(shader) {
  bindUniforms(shader);
  shader.vertexShader = replace(shader.vertexShader, "#include <begin_vertex>", TREE_SWAY);
}

/**
 * Seasonal leaf colour (per instance variation) and snow on top of the crown. Leaves are
 * told apart from bark by their colour, so one material can carry both.
 */
function addFoliageSeason(shader, deciduous) {
  shader.vertexShader = "varying float vPszLeafVariation;\n" + replace(shader.vertexShader, "#include <begin_vertex>", /* glsl */ `
    #ifdef USE_INSTANCING
      vPszLeafVariation = pszHash(vec2(instanceMatrix[3][0], instanceMatrix[3][2]) * 0.37);
    #else
      vPszLeafVariation = 0.5;
    #endif
  `);
  shader.fragmentShader = "varying float vPszLeafVariation;\n" + replace(shader.fragmentShader, "#include <color_fragment>",
    `diffuseColor.rgb = pszSeasonFoliage(diffuseColor.rgb, vPszLeafVariation, ${deciduous.toFixed(1)});`);
  addSnow(shader, 0.75);
}

/** Bush crowns (hedges): the whole crown sways, more at the top. */
function crownWind(shader) {
  bindUniforms(shader);
  addFoliageSeason(shader, 1);
  shader.vertexShader = replace(shader.vertexShader, "#include <begin_vertex>", /* glsl */ `
    #ifdef USE_INSTANCING
      vec2 pszBase = vec2(instanceMatrix[3][0], instanceMatrix[3][2]);
    #else
      vec2 pszBase = vec2(0.0);
    #endif
    float pszPhase = dot(pszBase, vec2(0.13, 0.09));
    float pszLift = clamp(transformed.y * 0.25 + 0.6, 0.0, 1.4);
    transformed.xz += vec2(sin(uTime * 1.3 + pszPhase), cos(uTime * 1.05 + pszPhase)) * uWind * 0.06 * pszLift;
  `);
}

/**
 * Shared by grass and flowers: the tufts thin out towards the edge of the field (each one
 * disappears at its own random distance, shrinking over a short band instead of popping),
 * and bend away from the wind in gusts rolling across the meadow plus a light flutter.
 * Needs pszRoot and pszPhase; scales `transformed` and displaces its xz.
 */
const GRASS_FIELD = /* glsl */ `
      float pszDistance = distance(pszRoot.xz, uGrassCenter.xz);
      float pszKeep = 1.0 - smoothstep(uGrassRadius * 0.45, uGrassRadius, pszDistance);
      float pszPick = pszHash(pszRoot.xz * 1.37 + 0.5) * 0.92;
      transformed *= smoothstep(pszPick, pszPick + 0.08, pszKeep);
      vec3 pszWindWorld = vec3(0.8, 0.0, 0.6);
      float pszGust = pszNoise(pszRoot.xz * 0.045 - pszWindWorld.xz * uTime * 1.7);
      pszGust = pszGust * pszGust * 1.6;
      // Wind direction in the instance's own (rotated) frame.
      vec2 pszWindLocal = vec2(dot(pszWindWorld, normalize(instanceMatrix[0].xyz)), dot(pszWindWorld, normalize(instanceMatrix[2].xyz)));
      vec2 pszFlutter = vec2(sin(uTime * 2.6 + pszPhase), cos(uTime * 2.1 + pszPhase * 1.3));
      transformed.xz += (pszWindLocal * (0.25 + pszGust) * 1.6 + pszFlutter * 0.3) * uWind * transformed.y * transformed.y;
`;

/** Ground's dry and lush patches (same noise as the `ground` shader), at the tuft's root. */
const GROUND_PATCHES = /* glsl */ `
      float pszDry = smoothstep(0.5, 0.85, pszNoise(pszRoot.xz * 0.025) * 0.7 + pszNoise(pszRoot.xz * 0.09) * 0.3);
      float pszLush = smoothstep(0.55, 0.85, pszNoise(pszRoot.xz * 0.04 + 17.0));
      vPszPatch = mix(vec3(1.0), vec3(1.12, 1.03, 0.72), pszDry * 0.55) * mix(vec3(1.0), vec3(0.8, 0.92, 0.78), pszLush * 0.5);
      vPszPatch *= pszGroundMacroTint(pszRoot.xz);
`;

/**
 * Grass blades near the player. Instance colour = the lawn under the tuft, vertex colour =
 * shading along the blade; the ground's patches, season, wetness and snow are applied the
 * same way as on the lawn, so tufts grow out of the ground instead of standing on it.
 */
function grassBlades(shader) {
  bindUniforms(shader, { uGrassCenter: sharedUniforms.uGrassCenter, uGrassRadius: sharedUniforms.uGrassRadius });
  shader.vertexShader = "uniform vec3 uGrassCenter;\nuniform float uGrassRadius;\nvarying vec3 vPszPatch;\n" +
    replace(shader.vertexShader, "#include <begin_vertex>", /* glsl */ `
      vec3 pszRoot = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
      float pszPhase = dot(pszRoot.xz, vec2(0.31, 0.23));
      ${GROUND_PATCHES}
      // Under snow only the tips show; autumn grass lies a little lower.
      transformed.y *= 1.0 - uSnow * 0.65 - uSeason.z * 0.1;
      ${GRASS_FIELD}
    `);
  // Both sides of a blade shade like the lawn (no flipped, dark back faces).
  shader.fragmentShader = "varying vec3 vPszPatch;\n" + replace(shader.fragmentShader, "#include <normal_fragment_begin>", "normal = normalize(vNormal);");
  shader.fragmentShader = replace(shader.fragmentShader, "#include <color_fragment>", `
    diffuseColor.rgb *= vPszPatch * mix(1.0, 0.72, uWetness);
    diffuseColor.rgb = pszSeasonGrass(diffuseColor.rgb);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.82, 0.85, 0.88), uSnow * 0.55);
  `);
}

/** Wildflowers in meadows: sway like grass, bloom in spring and summer only. */
function flowers(shader) {
  bindUniforms(shader, { uGrassCenter: sharedUniforms.uGrassCenter, uGrassRadius: sharedUniforms.uGrassRadius });
  shader.vertexShader = "uniform vec3 uGrassCenter;\nuniform float uGrassRadius;\n" +
    replace(shader.vertexShader, "#include <begin_vertex>", /* glsl */ `
      vec3 pszRoot = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
      float pszPhase = dot(pszRoot.xz, vec2(0.29, 0.21));
      float pszBloom = uSeason.x * 0.8 + uSeason.y + uSeason.z * 0.15;
      transformed *= pszBloom;
      ${GRASS_FIELD}
    `);
  // Stems (dark vertex colour) stay green; only the white heads take the instance colour.
  shader.vertexShader = replace(shader.vertexShader, "#include <color_vertex>", "if (color.r < 0.5) vColor.xyz = color.xyz;");
  shader.fragmentShader = replace(shader.fragmentShader, "#include <normal_fragment_begin>", "normal = normalize(vNormal);");
}

/**
 * Tree impostor: a camera-facing card (rotating about Y) showing the atlas frame closest to
 * the viewing direction in the tree's own frame. Fades in where the GLB tree fades out.
 */
function impostor(shader, material) {
  bindUniforms(shader);
  // Leaf colour per instance (the card has no bark worth keeping apart).
  shader.vertexShader = "varying float vPszLeafVariation;\nvarying vec3 vPszWorld;\n" + shader.vertexShader;
  shader.fragmentShader = "varying float vPszLeafVariation;\nvarying vec3 vPszWorld;\n" + replace(shader.fragmentShader, "#include <color_fragment>",
    `diffuseColor.rgb = pszSeasonFoliage(diffuseColor.rgb, vPszLeafVariation, ${material.userData.shaderParams?.deciduous ? "1.0" : "0.0"});`);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <emissivemap_fragment>", /* glsl */ `
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.9, 0.92, 0.96), pszSnowAmount(vPszWorld, 0.7) * 0.5);
  `, "before");
  const frames = material.userData.shaderParams?.frames ?? 8;
  shader.vertexShader = replace(shader.vertexShader, "#include <project_vertex>", /* glsl */ `
    vec3 pszRoot = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
    float pszScaleX = length(vec3(instanceMatrix[0][0], instanceMatrix[0][1], instanceMatrix[0][2]));
    float pszScaleY = length(vec3(instanceMatrix[1][0], instanceMatrix[1][1], instanceMatrix[1][2]));
    vec3 pszToCamera = cameraPosition - pszRoot;
    pszToCamera.y = 0.0;
    pszToCamera = normalize(pszToCamera + vec3(1e-5, 0.0, 0.0));
    vec3 pszRight = normalize(cross(vec3(0.0, 1.0, 0.0), pszToCamera));
    vec3 pszWorld = pszRoot + pszRight * position.x * pszScaleX + vec3(0.0, position.y * pszScaleY, 0.0);
    float pszYaw = atan(-instanceMatrix[0][2], instanceMatrix[0][0]);
    float pszRelative = atan(pszToCamera.x, pszToCamera.z) - pszYaw;
    float pszFrame = mod(floor(pszRelative / (6.2831853 / ${frames.toFixed(1)}) + 0.5), ${frames.toFixed(1)});
    #ifdef USE_MAP
      vMapUv = vec2((uv.x + pszFrame) / ${frames.toFixed(1)}, uv.y);
    #endif
    vPszLeafVariation = pszHash(pszRoot.xz * 0.37);
    vPszWorld = pszWorld;
    mvPosition = viewMatrix * vec4(pszWorld, 1.0);
    gl_Position = projectionMatrix * mvPosition;
  `);
  shader.vertexShader = replace(shader.vertexShader, "#include <fog_vertex>", /* glsl */ `
    #ifndef FLAT_SHADED
      vNormal = normalize((viewMatrix * vec4(pszToCamera * 0.55 + vec3(0.0, 0.85, 0.0), 0.0)).xyz);
    #endif
  `, "before");
  shader.fragmentShader = replace(shader.fragmentShader, "#include <clipping_planes_fragment>", /* glsl */ `
    if (length(vViewPosition) < mix(uLodFadeStart, uLodFadeEnd, pszDither())) discard;
  `);
}

/**
 * Lit tree impostor (foliage.js): a card turning about Y towards the camera. The two atlas
 * frames around the viewing direction are blended (no popping as the camera circles), the
 * colour is un-premultiplied from the black bake background (no dark fringes in mip levels),
 * alpha coverage is kept in small mips (distant forests do not thin out) and the baked
 * normals light it per pixel like the GLB trees. Cards closer than the LOD fade collapse in
 * the vertex shader, so they cost no fragments where the GLB trees stand.
 */
function treeImpostor(shader, material) {
  const frames = (material.userData.shaderParams?.frames ?? 12).toFixed(1);
  bindUniforms(shader, {
    uNormalAtlas: { value: material.userData.normalAtlas ?? null },
    uCardRadius: { value: material.userData.shaderParams?.cardRadius ?? 10 },
  });
  const varyings = /* glsl */ `
    varying float vPszLeafVariation;
    varying vec3 vPszWorld;
    varying vec2 vPszUv0;
    varying vec2 vPszUv1;
    varying float vPszBlend;
    varying vec3 vPszRight;
    varying vec3 vPszToCamera;
  `;
  shader.vertexShader = varyings + "uniform float uCardRadius;\n" + replace(shader.vertexShader, "#include <project_vertex>", /* glsl */ `
    vec3 pszRoot = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
    float pszScaleX = length(vec3(instanceMatrix[0][0], instanceMatrix[0][1], instanceMatrix[0][2]));
    float pszScaleY = length(vec3(instanceMatrix[1][0], instanceMatrix[1][1], instanceMatrix[1][2]));
    vec3 pszToCamera = cameraPosition - pszRoot;
    float pszDistance = length(pszToCamera);
    pszToCamera.y = 0.0;
    pszToCamera = normalize(pszToCamera + vec3(1e-5, 0.0, 0.0));
    vec3 pszRight = normalize(cross(vec3(0.0, 1.0, 0.0), pszToCamera));
    vec3 pszWorld = pszRoot + pszRight * position.x * pszScaleX + vec3(0.0, position.y * pszScaleY, 0.0);
    float pszYaw = atan(-instanceMatrix[0][2], instanceMatrix[0][0]);
    float pszFrame = mod((atan(pszToCamera.x, pszToCamera.z) - pszYaw) / (6.2831853 / ${frames}), ${frames});
    float pszFrame0 = floor(pszFrame);
    vPszBlend = pszFrame - pszFrame0;
    vPszUv0 = vec2((uv.x + pszFrame0) / ${frames}, uv.y);
    vPszUv1 = vec2((uv.x + mod(pszFrame0 + 1.0, ${frames})) / ${frames}, uv.y);
    vPszRight = pszRight;
    vPszToCamera = pszToCamera;
    vPszLeafVariation = pszHash(pszRoot.xz * 0.37);
    vPszWorld = pszWorld;
    mvPosition = viewMatrix * vec4(pszWorld, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    // Inside the GLB range: outside the clip volume, so the card is never rasterised.
    if (pszDistance + uCardRadius * max(pszScaleX, pszScaleY) < uLodFadeStart) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  `);
  shader.fragmentShader = varyings + "uniform sampler2D uNormalAtlas;\n" + shader.fragmentShader;
  shader.fragmentShader = replace(shader.fragmentShader, "#include <clipping_planes_fragment>", /* glsl */ `
    if (length(vViewPosition) < mix(uLodFadeStart, uLodFadeEnd, pszDither())) discard;
  `);
  shader.fragmentShader = shader.fragmentShader.replace("#include <map_fragment>", /* glsl */ `
    float pszT = smoothstep(0.15, 0.85, vPszBlend);
    // Blend only between frames (the same for the whole card, so the branch is coherent).
    vec2 pszUvA = pszT < 0.5 ? vPszUv0 : vPszUv1;
    vec2 pszUvB = pszT < 0.5 ? vPszUv1 : vPszUv0;
    float pszW = min(pszT, 1.0 - pszT);
    vec4 pszTexel = texture2D(map, pszUvA);
    if (pszW > 0.0) pszTexel = mix(pszTexel, texture2D(map, pszUvB), pszW);
    pszTexel.rgb /= max(pszTexel.a, 1e-3);
    vec2 pszTexels = vPszUv0 * vec2(textureSize(map, 0));
    float pszLod = 0.5 * log2(max(dot(dFdx(pszTexels), dFdx(pszTexels)), dot(dFdy(pszTexels), dFdy(pszTexels))));
    pszTexel.a *= 1.0 + max(pszLod, 0.0) * 0.3;
    diffuseColor *= pszTexel;
  `);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <color_fragment>",
    `diffuseColor.rgb = pszSeasonFoliage(diffuseColor.rgb, vPszLeafVariation, ${material.userData.shaderParams?.deciduous ? "1.0" : "0.0"});`);
  shader.fragmentShader = shader.fragmentShader.replace("#include <normal_fragment_begin>", /* glsl */ `
    float faceDirection = 1.0;
    vec3 pszBaked = texture2D(uNormalAtlas, pszUvA).xyz;
    if (pszW > 0.0) pszBaked = mix(pszBaked, texture2D(uNormalAtlas, pszUvB).xyz, pszW);
    pszBaked = pszBaked * 2.0 - 1.0;
    vec3 pszNormalWorld = normalize(vPszRight * pszBaked.x + vec3(0.0, 1.0, 0.0) * pszBaked.y + normalize(vPszToCamera) * pszBaked.z);
    vec3 normal = normalize((viewMatrix * vec4(pszNormalWorld, 0.0)).xyz);
    vec3 nonPerturbedNormal = normal;
  `);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <emissivemap_fragment>", /* glsl */ `
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.9, 0.92, 0.96), pszSnowAmount(vPszWorld, pszNormalWorld.y) * 0.75);
  `, "before");
}

/**
 * Alpha-tested fence infill (chain link, pickets, bar panels). Thin wires and bars average
 * away in the mipmaps, so a plain alpha test drops them a few metres off and only the posts
 * remain. Near, the averaged alpha is boosted per mip level to keep the wires solid; further
 * off it is compared with a screen-space dither instead, so the fence keeps its real coverage
 * (a chain-link fence fades to a light haze, a picket fence stays mostly solid).
 */
function fence(shader) {
  shader.fragmentShader = replace(shader.fragmentShader, "#include <map_fragment>", /* glsl */ `
    #ifdef USE_MAP
      vec2 pszTexels = vMapUv * vec2(textureSize(map, 0));
      float pszLod = max(0.0, 0.5 * log2(max(dot(dFdx(pszTexels), dFdx(pszTexels)), dot(dFdy(pszTexels), dFdy(pszTexels)))));
      float pszFar = smoothstep(1.5, 3.5, pszLod);
      float pszDither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      float pszAlpha = diffuseColor.a * mix(1.0 + pszLod * 0.35, 1.25, pszFar);
      diffuseColor.a = pszAlpha >= mix(0.5, pszDither, pszFar) ? 1.0 : 0.0;
    #endif
  `);
}

/**
 * Ponds, lakes and rivers: a glossy dielectric surface (reflections come from the sky's
 * environment map, so Fresnel makes it mirror-like at grazing angles and see-through dark
 * from above) with animated wave normals, sun glitter, rain rings and ice in winter.
 * shaderParams.flow (river ribbons): uv.x is metres along the river in its flow direction
 * and uv.y runs 0 → 1 across it, so ripples drift downstream and the banks are shallower.
 */
function water(shader, material) {
  bindUniforms(shader);
  const flow = Boolean(material?.userData?.shaderParams?.flow);
  shader.vertexShader = "varying vec2 vPszWaterUv;\n" + replace(shader.vertexShader, "#include <begin_vertex>", "vPszWaterUv = uv;");
  addWorldPosition(shader);
  shader.fragmentShader = "varying vec2 vPszWaterUv;\n" + replace(shader.fragmentShader, "#include <common>", /* glsl */ `
    // Wind waves as a sum of directional sine waves with deep-water dispersion (ω² = g·k),
    // spread around the wind direction; returns (slope x, slope z, height). Waves shorter than
    // a few pixels (foot = metres per pixel) fade out instead of sparkling.
    vec3 pszWaves(vec2 p, float t, float wind, float foot) {
      vec3 sum = vec3(0.0);
      float angle = 0.4;
      float wavelength = 7.0;
      for (int i = 0; i < 9; i++) {
        vec2 dir = vec2(cos(angle), sin(angle));
        float k = 6.2831853 / wavelength;
        float omega = sqrt(9.81 * k);
        float amplitude = wavelength * 0.012 * (0.6 + 0.4 * wind) * (1.0 - smoothstep(0.08, 0.35, foot / wavelength));
        float phase = dot(dir, p) * k - omega * t * 0.6 + float(i) * 1.7;
        sum.xy += amplitude * k * cos(phase) * dir;
        sum.z += amplitude * sin(phase);
        angle += 2.39996;
        wavelength *= 0.68;
      }
      return sum;
    }
    // Expanding rings of rain drops: one drop per 0.7 m cell at a random moment of its cycle.
    vec2 pszRainRings(vec2 p, float t) {
      vec2 slope = vec2(0.0);
      for (int k = 0; k < 2; k++) {
        vec2 q = p / 0.7 + float(k) * vec2(0.37, 0.71);
        vec2 cell = floor(q);
        vec2 local = fract(q) - 0.5 - (vec2(pszHash(cell), pszHash(cell + 13.1)) - 0.5) * 0.5;
        float phase = fract(t * 0.9 + pszHash(cell + 7.7));
        float radius = phase * 0.45;
        float d = length(local);
        float ring = sin((d - radius) * 70.0) * smoothstep(0.08, 0.0, abs(d - radius)) * (1.0 - phase);
        slope += normalize(local + 1e-4) * ring;
      }
      return slope;
    }
  `, "after");
  shader.fragmentShader = replace(shader.fragmentShader, "#include <roughnessmap_fragment>", /* glsl */ `
    float pszT = uTime;
    vec2 pszP = vPszWorld.xz;
    ${flow ? `
    // Along the river: ripples carried downstream, slower near the banks.
    float pszBank = 1.0 - abs(vPszWaterUv.y * 2.0 - 1.0);
    pszP = vec2(vPszWaterUv.x - pszT * (0.35 + 0.65 * pszBank), vPszWaterUv.y * 4.0);
    ` : "float pszBank = 1.0;"}
    float pszWind = 0.4 + uWind;
    float pszFoot = length(fwidth(vPszWorld.xz));
    vec3 pszWave = pszWaves(pszP, pszT, pszWind, pszFoot);
    // Gusts: patches of rougher and calmer water drifting across.
    float pszGust = 0.45 + 0.9 * pszNoise(vPszWorld.xz * 0.03 + vec2(pszT * 0.05, pszT * 0.02));
    vec2 pszSlope = pszWave.xy * pszGust;
    float pszH0 = pszWave.z * 4.0 + 0.5;
    // Rivers are choppier than still ponds.
    pszSlope *= ${flow ? "1.4" : "1.0"};
    if (uWetness > 0.05) pszSlope += pszRainRings(vPszWorld.xz, pszT) * 0.3 * uWetness * (1.0 - smoothstep(0.02, 0.08, pszFoot));
    // Ice: ponds freeze in winter (snow cover), waves stop and snow drifts lie on top.
    float pszIce = smoothstep(0.25, 0.7, uSnow) * ${flow ? "0.55" : "1.0"};
    pszSlope *= 1.0 - pszIce * 0.97;
    // Deep water is dark, a little green-brown like Silesian ponds; the shallow banks of a
    // river show their muddy bed.
    float pszTint = pszNoise(vPszWorld.xz * 0.04);
    vec3 pszDeep = mix(vec3(0.028, 0.06, 0.062), vec3(0.04, 0.07, 0.05), pszTint);
    vec3 pszShallow = vec3(0.16, 0.15, 0.1);
    diffuseColor.rgb = mix(pszShallow, pszDeep, smoothstep(0.0, 0.45, pszBank));
    // Wave crests catch a little scattered light.
    diffuseColor.rgb += vec3(0.02, 0.035, 0.03) * smoothstep(0.55, 0.9, pszH0);
    // Waves too small to draw still blur the reflection a little (more with distance).
    roughnessFactor = 0.02 + (0.03 * pszWind + smoothstep(0.05, 1.0, pszFoot) * 0.08) * (1.0 - pszIce);
    vec3 pszIceColor = vec3(0.62, 0.7, 0.74) * (0.85 + 0.15 * pszNoise(vPszWorld.xz * 0.8));
    diffuseColor.rgb = mix(diffuseColor.rgb, pszIceColor, pszIce * 0.8);
    roughnessFactor = mix(roughnessFactor, 0.22, pszIce);
    float pszIceSnow = pszIce * pszSnowAmount(vPszWorld, 1.0);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.9, 0.92, 0.96), pszIceSnow);
    roughnessFactor = mix(roughnessFactor, 0.75, pszIceSnow);
  `);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <normal_fragment_maps>", /* glsl */ `
    // The surface is horizontal: rebuild the normal from the wave slope in world space.
    normal = normalize((viewMatrix * vec4(normalize(vec3(-pszSlope.x, 1.0, -pszSlope.y)), 0.0)).xyz);
  `);
}

const PATCHES = { water, wet, ground, concrete, field, building, fence, lamp, lightPool, treeWind, treeWindDepth, crownWind, grassBlades, flowers, impostor, treeImpostor };

/** Idempotently installs the shader extension named by `material.userData.shader`. */
export function applyMaterialShader(material) {
  const name = material?.userData?.shader;
  if (!name || material.userData.shaderInstalled) return material;
  const patch = PATCHES[name];
  if (!patch) throw new Error(`Nieznany shader materiału: ${name}`);
  material.onBeforeCompile = (shader) => patch(shader, material);
  const key = `${name}:${JSON.stringify(material.userData.shaderParams ?? null)}`;
  material.customProgramCacheKey = () => key;
  material.userData.shaderInstalled = true;
  material.needsUpdate = true;
  return material;
}
