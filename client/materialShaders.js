import * as THREE from "three";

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
};

const COMMON = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform float uWetness;
uniform float uWind;
uniform float uLodFadeStart;
uniform float uLodFadeEnd;
uniform vec4 uSeason;
uniform float uSnow;
float pszHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float pszNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(pszHash(i), pszHash(i + vec2(1.0, 0.0)), u.x),
             mix(pszHash(i + vec2(0.0, 1.0)), pszHash(i + vec2(1.0, 1.0)), u.x), u.y);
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
    {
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

/** Wet asphalt and paving: darker, glossier, with puddles in noise-shaped hollows. */
function wet(shader) {
  bindUniforms(shader);
  shader.vertexShader = WORLD_POSITION_VARYING.vertexHead + replace(
    shader.vertexShader, "#include <begin_vertex>", WORLD_POSITION_VARYING.vertexBody
  );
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
 * Grass ground: breaks texture tiling with a second, rotated and scaled sample blended by
 * noise, and adds large dry/lush patches in world space. Gets darker when wet.
 */
function ground(shader) {
  bindUniforms(shader);
  shader.vertexShader = WORLD_POSITION_VARYING.vertexHead + replace(
    shader.vertexShader, "#include <begin_vertex>", WORLD_POSITION_VARYING.vertexBody
  );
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
    diffuseColor.rgb *= mix(1.0, 0.72, uWetness);
    diffuseColor.rgb = pszSeasonGrass(diffuseColor.rgb);
    `
  );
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
  addSnow(shader, 1);
}

/**
 * Procedural facade: windows with frames, mullions and sills, brick or plaster, a darker
 * plinth, and lit rooms at night. Per-vertex attributes (see world.js buildWallGeometry):
 *   facade       = (distance along wall, wall length, building seed, flags)
 *   windowParams = (spacing, window width, window height, building height)
 * flags: style (0 plaster, 1 brick, 2 wood, 3 panel) + 4 if windows + 8 if the door wall.
 */
function facade(shader) {
  bindUniforms(shader);
  shader.vertexShader = /* glsl */ `
    attribute vec4 facade;
    attribute vec4 windowParams;
    varying vec4 vFacade;
    varying vec4 vWindow;
    varying float vPszY;
  ` + replace(shader.vertexShader, "#include <begin_vertex>", /* glsl */ `
    vFacade = facade;
    vWindow = windowParams;
    vPszY = transformed.y;
  `);
  shader.fragmentShader = /* glsl */ `
    varying vec4 vFacade;
    varying vec4 vWindow;
    varying float vPszY;
  ` + replace(shader.fragmentShader, "#include <color_fragment>", /* glsl */ `
    float pszGlass = 0.0;
    float pszLit = 0.0;
    {
      float t = vFacade.x;
      float wallLength = vFacade.y;
      float seed = vFacade.z;
      float flags = vFacade.w + 0.5;
      float style = mod(floor(flags), 4.0);
      bool hasWindows = mod(floor(flags / 4.0), 2.0) > 0.5;
      bool doorWall = mod(floor(flags / 8.0), 2.0) > 0.5;
      float y = vPszY;
      vec3 base = diffuseColor.rgb;
      if (style > 0.5 && style < 1.5) {
        float row = floor(y / 0.077);
        float shifted = t / 0.25 + mod(row, 2.0) * 0.5;
        vec2 cell = vec2(floor(shifted), row);
        vec2 f = vec2(fract(shifted), fract(y / 0.077));
        bool mortar = f.x < 0.05 || f.y < 0.14;
        float tone = 0.82 + pszHash(cell + seed) * 0.3;
        diffuseColor.rgb = mortar ? vec3(0.72, 0.69, 0.64) : base * tone;
      } else if (style > 2.5) {
        // Prefabricated panels: joints every 3 m horizontally and per storey.
        float joint = step(fract(t / 3.0), 0.006) + step(fract((y - 0.2) / 2.8), 0.008);
        diffuseColor.rgb *= 1.0 - clamp(joint, 0.0, 1.0) * 0.35;
      }
      if (y < 0.55) diffuseColor.rgb *= 0.7;

      float frame = 0.0;
      float sill = 0.0;
      if (hasWindows && wallLength >= 4.5) {
        float count = max(1.0, floor((wallLength - 2.0) / vWindow.x));
        float spacing = wallLength / (count + 1.0);
        float column = clamp(floor(t / spacing + 0.5), 1.0, count);
        float center = column * spacing;
        float width = min(vWindow.y, (wallLength - 2.0) / count * 0.38);
        float height = vWindow.z;
        float floors = clamp(floor(vWindow.w / 3.1), 1.0, 10.0);
        float storey = clamp(floor((y - 0.1) / 3.1), 0.0, floors - 1.0);
        float middle = 1.65 + storey * 3.1;
        bool skip = doorWall && storey < 0.5 && abs(center / wallLength - 0.5) < 0.16;
        if (!skip && middle + height * 0.5 < vWindow.w - 0.25) {
          vec2 d = abs(vec2(t - center, y - middle));
          vec2 halfSize = vec2(width, height) * 0.5;
          if (d.x < halfSize.x && d.y < halfSize.y) {
            bool inner = d.x < halfSize.x - 0.07 && d.y < halfSize.y - 0.07;
            bool mullion = d.x < 0.025 || abs(y - (middle + height * 0.18)) < 0.025;
            if (inner && !mullion) pszGlass = 1.0; else frame = 1.0;
            pszLit = step(pszHash(vec2(column + seed * 0.37, storey + seed)), 0.42);
          } else if (d.x < halfSize.x + 0.07 && y < middle - halfSize.y && y > middle - halfSize.y - 0.07) {
            sill = 1.0;
          } else if (d.x < halfSize.x + 0.12 && d.y < halfSize.y + 0.12) {
            // Window reveal: a soft dark rim suggests depth.
            diffuseColor.rgb *= 0.86;
          }
        }
      }
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.92, 0.88), frame);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.84, 0.82, 0.78), sill);
      // Interior seen through glass: dark by day, warm when the room light is on.
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.07, 0.09, 0.11), pszGlass);
    }
  `);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <roughnessmap_fragment>",
    "roughnessFactor = mix(roughnessFactor, 0.05, pszGlass);");
  shader.fragmentShader = replace(shader.fragmentShader, "#include <metalnessmap_fragment>",
    "metalnessFactor = mix(metalnessFactor, 0.55, pszGlass);");
  shader.fragmentShader = replace(shader.fragmentShader, "#include <emissivemap_fragment>",
    "totalEmissiveRadiance += pszGlass * pszLit * uNight * vec3(1.0, 0.7, 0.4) * 0.9;");
}

/** Roofs: tiles from the texture set, standing-seam metal, or plain membrane. */
function roof(shader) {
  bindUniforms(shader);
  shader.vertexShader = "attribute float roofStyle;\nvarying float vRoofStyle;\nvarying vec2 vRoofUv;\n" +
    replace(shader.vertexShader, "#include <begin_vertex>", "vRoofStyle = roofStyle;\nvRoofUv = uv;");
  shader.fragmentShader = "varying float vRoofStyle;\nvarying vec2 vRoofUv;\n" + shader.fragmentShader
    .replace("#include <map_fragment>", /* glsl */ `
      #ifdef USE_MAP
        vec4 sampledDiffuseColor = texture2D(map, vMapUv);
        if (vRoofStyle < 0.5) {
          diffuseColor *= sampledDiffuseColor;
        } else if (vRoofStyle < 1.5) {
          float seam = fract(vRoofUv.x / 0.55);
          diffuseColor.rgb *= 0.86 + 0.14 * smoothstep(0.0, 0.06, seam) * smoothstep(0.0, 0.06, 1.0 - seam);
        } else {
          diffuseColor.rgb *= 0.88 + 0.12 * pszNoise(vRoofUv * 0.7);
        }
      #endif
    `)
    .replace("#include <normal_fragment_maps>", THREE.ShaderChunk.normal_fragment_maps
      .replace("mapN.xy *= normalScale;", "mapN.xy *= normalScale * (vRoofStyle < 0.5 ? 1.0 : 0.05);"));
  shader.fragmentShader = replace(shader.fragmentShader, "#include <metalnessmap_fragment>",
    "if (vRoofStyle > 0.5 && vRoofStyle < 1.5) { metalnessFactor = 0.55; roughnessFactor = 0.42; }");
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

const PATCHES = { wet, ground, field, facade, roof, lamp, lightPool, treeWind, treeWindDepth, crownWind, grassBlades, flowers, impostor, treeImpostor };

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
