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
};

const COMMON = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform float uWetness;
uniform float uWind;
uniform float uLodFadeStart;
uniform float uLodFadeEnd;
float pszHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float pszNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(pszHash(i), pszHash(i + vec2(1.0, 0.0)), u.x),
             mix(pszHash(i + vec2(0.0, 1.0)), pszHash(i + vec2(1.0, 1.0)), u.x), u.y);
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
    `
  );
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

/** Wind sway for GLB trees (bending grows with height) plus the far LOD dither fade. */
function treeWind(shader) {
  bindUniforms(shader);
  shader.vertexShader = replace(shader.vertexShader, "#include <begin_vertex>", /* glsl */ `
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
  `);
  shader.fragmentShader = replace(shader.fragmentShader, "#include <clipping_planes_fragment>", /* glsl */ `
    if (length(vViewPosition) > mix(uLodFadeStart, uLodFadeEnd, pszDither())) discard;
  `);
}

/** Simple sphere/cone crowns: the whole crown sways, more at the top. */
function crownWind(shader) {
  bindUniforms(shader);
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

/** Grass blades near the player: sway with height, shrink towards the edge of the field. */
function grassBlades(shader) {
  bindUniforms(shader, { uGrassCenter: sharedUniforms.uGrassCenter, uGrassRadius: sharedUniforms.uGrassRadius });
  shader.vertexShader = "uniform vec3 uGrassCenter;\nuniform float uGrassRadius;\n" +
    replace(shader.vertexShader, "#include <begin_vertex>", /* glsl */ `
      vec3 pszRoot = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
      float pszEdge = 1.0 - smoothstep(uGrassRadius * 0.7, uGrassRadius, distance(pszRoot.xz, uGrassCenter.xz));
      transformed *= pszEdge;
      float pszPhase = dot(pszRoot.xz, vec2(0.31, 0.23));
      transformed.xz += vec2(sin(uTime * 2.1 + pszPhase), cos(uTime * 1.7 + pszPhase)) * uWind * 0.12 * transformed.y * transformed.y;
    `);
  // Both sides of a blade shade like the lawn (no flipped, dark back faces).
  shader.fragmentShader = replace(shader.fragmentShader, "#include <normal_fragment_begin>", "normal = normalize(vNormal);");
}

/**
 * Tree impostor: a camera-facing card (rotating about Y) showing the atlas frame closest to
 * the viewing direction in the tree's own frame. Fades in where the GLB tree fades out.
 */
function impostor(shader, material) {
  bindUniforms(shader);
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

const PATCHES = { wet, ground, facade, roof, lamp, lightPool, treeWind, crownWind, grassBlades, impostor };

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
