import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { sharedUniforms } from "./materialShaders.js";
import { tunable } from "./tuning.js";

/**
 * Low-poly people drawn as one InstancedMesh: a body built from simple solids (1.75 m tall,
 * facing -Z), coloured per instance (top, trousers, skin, hair) and animated in the vertex
 * shader: legs and arms swing about the hips and shoulders with the walking phase.
 *
 * Per vertex: `aPart` (0 skin, 1 top, 2 trousers, 3 shoes, 4 hair) and `aLimb` (0 body,
 * 1/2 left/right leg, 3/4 left/right arm). Per instance: `aTop`, `aBottom`, `aSkin`,
 * `aHair` (colours) and `aGait` (phase in radians, stride 0 standing … 1 walking … 1.6 running).
 */

const HIP = 0.93;
const SHOULDER = 1.43;

function tagged(geometry, part, limb) {
  const count = geometry.attributes.position.count;
  geometry.setAttribute("aPart", new THREE.Float32BufferAttribute(new Float32Array(count).fill(part), 1));
  geometry.setAttribute("aLimb", new THREE.Float32BufferAttribute(new Float32Array(count).fill(limb), 1));
  // Merging needs the same attributes everywhere.
  if (geometry.attributes.uv) geometry.deleteAttribute("uv");
  return geometry.index ? geometry.toNonIndexed() : geometry;
}

function cylinder(radiusTop, radiusBottom, bottom, top, x, z, segments = 7) {
  const geometry = new THREE.CylinderGeometry(radiusTop, radiusBottom, top - bottom, segments, 1);
  geometry.translate(x, (top + bottom) / 2, z);
  return geometry;
}

export function createHumanGeometry() {
  const parts = [];
  for (const side of [-1, 1]) {
    const leg = side < 0 ? 1 : 2;
    const arm = side < 0 ? 3 : 4;
    // Legs: thigh to ankle, trousers; shoes a little ahead of the ankle.
    parts.push(tagged(cylinder(0.078, 0.056, 0.08, HIP, side * 0.1, 0), 2, leg));
    const shoe = new THREE.BoxGeometry(0.1, 0.08, 0.25);
    shoe.translate(side * 0.1, 0.04, -0.045);
    parts.push(tagged(shoe, 3, leg));
    // Arms: sleeve, forearm, hand.
    const shoulderX = side * 0.235;
    parts.push(tagged(cylinder(0.058, 0.05, 1.13, SHOULDER, shoulderX, 0), 1, arm));
    parts.push(tagged(cylinder(0.045, 0.038, 0.86, 1.13, shoulderX + side * 0.01, 0), 0, arm));
    const hand = new THREE.SphereGeometry(0.045, 6, 4);
    hand.scale(0.8, 1.2, 0.9);
    hand.translate(shoulderX + side * 0.012, 0.81, 0);
    parts.push(tagged(hand, 0, arm));
  }
  // Hips and torso, flattened front to back.
  const hips = cylinder(0.175, 0.165, 0.86, 1.02, 0, 0, 9);
  hips.scale(1, 1, 0.68);
  parts.push(tagged(hips, 2, 0));
  const torso = cylinder(0.2, 0.17, 1.0, 1.47, 0, 0, 9);
  torso.scale(1, 1, 0.62);
  parts.push(tagged(torso, 1, 0));
  const shoulders = new THREE.SphereGeometry(0.2, 9, 4, 0, Math.PI * 2, 0, Math.PI / 2);
  shoulders.scale(1.02, 0.35, 0.6);
  shoulders.translate(0, 1.465, 0);
  parts.push(tagged(shoulders, 1, 0));
  parts.push(tagged(cylinder(0.05, 0.055, 1.48, 1.57, 0, 0, 6), 0, 0));
  const head = new THREE.SphereGeometry(0.105, 10, 8);
  head.scale(0.92, 1.12, 1);
  head.translate(0, 1.655, -0.01);
  parts.push(tagged(head, 0, 0));
  const nose = new THREE.BoxGeometry(0.03, 0.04, 0.03);
  nose.translate(0, 1.64, -0.115);
  parts.push(tagged(nose, 0, 0));
  // Hair: a cap over the top and back of the head.
  const hair = new THREE.SphereGeometry(0.112, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.55);
  hair.rotateX(0.35);
  hair.scale(0.95, 1.1, 1.04);
  hair.translate(0, 1.675, 0.005);
  parts.push(tagged(hair, 4, 0));

  const geometry = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

const HUMAN_VERTEX_HEAD = /* glsl */ `
attribute float aPart;
attribute float aLimb;
attribute vec3 aTop;
attribute vec3 aBottom;
attribute vec3 aSkin;
attribute vec3 aHair;
attribute vec2 aGait;
varying vec3 vPszHumanColor;
// Rotation about the x axis through height pivotY.
vec3 pszSwing(vec3 p, float pivotY, float angle) {
  float s = sin(angle);
  float c = cos(angle);
  vec3 q = p - vec3(0.0, pivotY, 0.0);
  return vec3(q.x, q.y * c - q.z * s, q.y * s + q.z * c) + vec3(0.0, pivotY, 0.0);
}
`;

// Swing angle of this vertex's limb about its pivot (hips for legs, shoulders for arms).
const HUMAN_LIMB = /* glsl */ `
  float pszPhase = aGait.x;
  float pszStride = aGait.y;
  float pszLegSign = aLimb > 0.5 && aLimb < 1.5 ? 1.0 : aLimb > 1.5 && aLimb < 2.5 ? -1.0 : 0.0;
  float pszArmSign = aLimb > 2.5 && aLimb < 3.5 ? -1.0 : aLimb > 3.5 ? 1.0 : 0.0;
  float pszSwingAngle = sin(pszPhase) * min(pszStride, 1.6);
  float pszLimbAngle = pszLegSign * pszSwingAngle * 0.42 + pszArmSign * pszSwingAngle * 0.35;
  float pszPivot = pszLegSign != 0.0 ? ${HIP.toFixed(2)} : ${SHOULDER.toFixed(2)};
`;

const HUMAN_NORMAL = /* glsl */ `
  ${HUMAN_LIMB}
  objectNormal = pszSwing(objectNormal, 0.0, pszLimbAngle);
`;

const HUMAN_POSITION = /* glsl */ `
  transformed = pszSwing(transformed, pszPivot, pszLimbAngle);
  // The foot in the air lifts a little.
  transformed.y += max(0.0, -pszLegSign * cos(pszPhase)) * 0.05 * min(pszStride, 1.0) * abs(pszLegSign);
  // Body bobs twice per stride and leans forward when running.
  transformed.y += abs(cos(pszPhase)) * 0.025 * min(pszStride, 1.6);
  transformed.z -= max(0.0, pszStride - 1.0) * 0.12 * (transformed.y / 1.7);
  vPszHumanColor = aPart < 0.5 ? aSkin : aPart < 1.5 ? aTop : aPart < 2.5 ? aBottom : aPart < 3.5 ? vec3(0.06, 0.055, 0.05) : aHair;
`;

/** Material for people: colours and the walking animation come from instance attributes. */
export function createHumanMaterial() {
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85 });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = sharedUniforms.uTime;
    // Three.js transforms the normal (beginnormal → defaultnormal) before the position
    // (begin_vertex), so the limb's swing is worked out in the first and reused in the second.
    shader.vertexShader = HUMAN_VERTEX_HEAD + shader.vertexShader
      .replace("#include <beginnormal_vertex>", `#include <beginnormal_vertex>\n${HUMAN_NORMAL}`)
      .replace("#include <begin_vertex>", `#include <begin_vertex>\n${HUMAN_POSITION}`);
    shader.fragmentShader = "varying vec3 vPszHumanColor;\n" + shader.fragmentShader.replace(
      "#include <color_fragment>",
      "#include <color_fragment>\n  diffuseColor.rgb *= vPszHumanColor;"
    );
  };
  material.customProgramCacheKey = () => "psz-human";
  return material;
}

/** Plausible clothes and looks for Polish streets, drawn from `random` ([0, 1)). */
const LOOKS = tunable("humans", {
  tops: ["#2d3a4f", "#4a4a4a", "#7b1e24", "#d9d4c8", "#1f4a32", "#2a5f8f", "#8a6d3b", "#3b3b5c", "#b04a2a", "#6b7b8c", "#1b1b1d", "#c9b28f", "#5c2d50", "#e0e0dc"],
  bottoms: ["#1f2a44", "#2b2b2b", "#3b4c66", "#4a3f35", "#5f5a52", "#15181e", "#6d6a64", "#2f3d52"],
  skins: ["#f1c8a8", "#e6b894", "#d9a57f", "#c68c63", "#f5d3bb", "#a8714d"],
  hairs: ["#2a1d14", "#4a3221", "#6b4a2e", "#9c7a4c", "#c9b38a", "#8f8f8f", "#151313", "#d8d2c6"],
  /** Extra width of people dressed for winter (chance, added width). */
  winterChance: 0.15,
  winterWidth: 0.05,
});

export function randomLook(random) {
  const pick = (list) => new THREE.Color(list[Math.floor(random() * list.length)]);
  const winterish = random() < LOOKS.winterChance;
  return {
    top: pick(LOOKS.tops).multiplyScalar(0.85 + random() * 0.3),
    bottom: pick(LOOKS.bottoms),
    skin: pick(LOOKS.skins),
    hair: pick(LOOKS.hairs),
    height: (random() < 0.5 ? 0.94 : 1.0) + random() * 0.08,
    width: 0.92 + random() * 0.16 + (winterish ? LOOKS.winterWidth : 0),
  };
}

/**
 * A crowd: an InstancedMesh with room for `capacity` people. Each frame, write people with
 * `set(index, x, y, z, yaw, phase, stride, look)` and finish with `commit(count)`.
 */
export function createCrowdMesh(capacity, { castShadow = true } = {}) {
  const geometry = createHumanGeometry();
  const attributes = {};
  for (const [name, size] of [["aTop", 3], ["aBottom", 3], ["aSkin", 3], ["aHair", 3], ["aGait", 2]]) {
    attributes[name] = new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size);
    attributes[name].setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, attributes[name]);
  }
  const mesh = new THREE.InstancedMesh(geometry, createHumanMaterial(), capacity);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.castShadow = castShadow;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  mesh.count = 0;
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  return {
    mesh,
    capacity,
    set(index, x, y, z, yaw, phase, stride, look) {
      position.set(x, y, z);
      quaternion.setFromAxisAngle(up, yaw);
      scale.set(look.width, look.height, look.width);
      matrix.compose(position, quaternion, scale);
      mesh.setMatrixAt(index, matrix);
      look.top.toArray(attributes.aTop.array, index * 3);
      look.bottom.toArray(attributes.aBottom.array, index * 3);
      look.skin.toArray(attributes.aSkin.array, index * 3);
      look.hair.toArray(attributes.aHair.array, index * 3);
      attributes.aGait.array[index * 2] = phase;
      attributes.aGait.array[index * 2 + 1] = stride;
    },
    commit(count) {
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
      for (const attribute of Object.values(attributes)) attribute.needsUpdate = true;
    },
  };
}
