import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { tunable } from "./tuning.js";

/**
 * Other people's cars (traffic and parked cars) as one InstancedMesh. The geometry is the
 * low-poly cab model with its roof sign removed; its vertex colours tell the parts apart:
 * the yellow paint (and the chequered stripe) takes each car's own colour, the windows get
 * glossy, the head and tail lamps glow per instance (`aCarLights`: headlights, brake lights).
 * The model faces -Z like the player's car.
 */

const cabUrl = new URL("../models/vehicles/yellow-cab.glb", import.meta.url).href;

const near = (color, r, g, b, tolerance = 0.04) =>
  Math.abs(color[0] - r) < tolerance && Math.abs(color[1] - g) < tolerance && Math.abs(color[2] - b) < tolerance;

/** Car colours as seen on Polish roads: mostly grey, silver, black, white; some colour. */
const VEHICLES = tunable("vehicles", {
  /** NPC car paints with relative weights. */
  paints: [
    { color: "#9ea3a8", weight: 14 },
    { color: "#55595e", weight: 12 },
    { color: "#15171a", weight: 12 },
    { color: "#e9e9e6", weight: 12 },
    { color: "#2c3e5c", weight: 7 },
    { color: "#7d0f14", weight: 5 },
    { color: "#1f3b2c", weight: 3 },
    { color: "#8c8270", weight: 3 },
    { color: "#3c6ea8", weight: 3 },
    { color: "#b7b9b5", weight: 8 },
    { color: "#5b2a1f", weight: 2 },
    { color: "#c95a18", weight: 1 },
    { color: "#23262b", weight: 8 },
    { color: "#6e7378", weight: 6 },
    { color: "#d8cfb8", weight: 2 },
  ],
});

export function randomPaint(random) {
  const paints = VEHICLES.paints;
  let roll = random() * paints.reduce((sum, paint) => sum + paint.weight, 0);
  for (const { color, weight } of paints) {
    roll -= weight;
    if (roll < 0) return new THREE.Color(color);
  }
  return new THREE.Color(paints[0].color);
}

/**
 * Builds the merged car geometry from the cab's meshes (body and four wheels) with the
 * `aMat` attribute: 0 other, 1 paint, 2 glass, 3 headlamp, 4 tail lamp.
 */
export function buildCarGeometry(scene) {
  scene.updateMatrixWorld(true);
  const parts = [];
  scene.traverse((child) => {
    if (!child.isMesh) return;
    let geometry = child.geometry.clone().applyMatrix4(child.matrixWorld);
    geometry = geometry.index ? geometry.toNonIndexed() : geometry;
    const position = geometry.attributes.position;
    const color = geometry.attributes.color;
    const kept = [];
    // Drop the taxi sign on the roof: every triangle above the roof line.
    for (let index = 0; index < position.count; index += 3) {
      const top = Math.max(position.getY(index), position.getY(index + 1), position.getY(index + 2));
      if (top <= 1.47) kept.push(index);
    }
    const out = new THREE.BufferGeometry();
    const positions = new Float32Array(kept.length * 9);
    const normals = new Float32Array(kept.length * 9);
    const colors = new Float32Array(kept.length * 9);
    const materials = new Float32Array(kept.length * 3);
    const rgb = [0, 0, 0];
    kept.forEach((start, triangle) => {
      for (let corner = 0; corner < 3; corner++) {
        const source = start + corner;
        const target = triangle * 3 + corner;
        positions.set([position.getX(source), position.getY(source), position.getZ(source)], target * 3);
        normals.set([geometry.attributes.normal.getX(source), geometry.attributes.normal.getY(source), geometry.attributes.normal.getZ(source)], target * 3);
        rgb[0] = color ? color.getX(source) : 0.3;
        rgb[1] = color ? color.getY(source) : 0.3;
        rgb[2] = color ? color.getZ(source) : 0.3;
        colors.set(rgb, target * 3);
        const y = position.getY(source);
        const z = position.getZ(source);
        let kind = 0;
        if (near(rgb, 0.81, 0.39, 0.02, 0.06)) kind = 1;
        else if (near(rgb, 0.03, 0.03, 0.03, 0.015) && Math.abs(z) < 1.05 && y > 0.46 && y < 0.84) kind = 1;
        else if (near(rgb, 0.06, 0.08, 0.11, 0.03)) kind = 2;
        // Headlamps: the light parts at the front corners (not the bumper in between).
        else if (near(rgb, 0.53, 0.43, 0.36, 0.05) && z > 2.0 && Math.abs(position.getX(source)) > 0.45) kind = 3;
        else if (near(rgb, 0.57, 0.08, 0.07, 0.06)) kind = 4;
        materials[target] = kind;
      }
    });
    out.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    out.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
    out.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    out.setAttribute("aMat", new THREE.Float32BufferAttribute(materials, 1));
    parts.push(out);
    geometry.dispose();
  });
  const merged = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  // The cab's front is +Z; turn it to face -Z like the player's car.
  merged.rotateY(Math.PI);
  merged.computeBoundingSphere();
  return merged;
}

function createCarMaterial() {
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.05 });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = /* glsl */ `
      attribute float aMat;
      attribute vec3 aCarColor;
      attribute vec2 aCarLights;
      varying float vPszMat;
      varying vec2 vPszLights;
    ` + shader.vertexShader.replace("#include <color_vertex>", /* glsl */ `
      #include <color_vertex>
      vPszMat = aMat;
      vPszLights = aCarLights;
      if (aMat > 0.5 && aMat < 1.5) vColor.rgb = aCarColor;
    `);
    shader.fragmentShader = /* glsl */ `
      varying float vPszMat;
      varying vec2 vPszLights;
    ` + shader.fragmentShader
      .replace("#include <roughnessmap_fragment>", /* glsl */ `
        #include <roughnessmap_fragment>
        if (vPszMat > 0.5 && vPszMat < 1.5) { roughnessFactor = 0.32; }
        else if (vPszMat > 1.5 && vPszMat < 2.5) { roughnessFactor = 0.06; diffuseColor.rgb *= 0.6; }
      `)
      .replace("#include <emissivemap_fragment>", /* glsl */ `
        #include <emissivemap_fragment>
        if (vPszMat > 2.5 && vPszMat < 3.5) totalEmissiveRadiance += vec3(1.0, 0.92, 0.78) * vPszLights.x * 6.0;
        else if (vPszMat > 3.5) totalEmissiveRadiance += vec3(1.0, 0.06, 0.03) * (vPszLights.x * 0.9 + vPszLights.y * 4.0);
      `);
  };
  material.customProgramCacheKey = () => "psz-npc-car";
  return material;
}

/**
 * The fleet of other cars. Each frame: `set(index, x, y, z, yaw, pitch, roll, paint, head,
 * brake)` for every car, then `commit(count)`.
 */
export async function createCarFleet(capacity) {
  const gltf = await new GLTFLoader().loadAsync(cabUrl);
  const geometry = buildCarGeometry(gltf.scene);
  const colorAttribute = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
  const lightsAttribute = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 2), 2);
  colorAttribute.setUsage(THREE.DynamicDrawUsage);
  lightsAttribute.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute("aCarColor", colorAttribute);
  geometry.setAttribute("aCarLights", lightsAttribute);
  const mesh = new THREE.InstancedMesh(geometry, createCarMaterial(), capacity);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  mesh.count = 0;
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const euler = new THREE.Euler(0, 0, 0, "YXZ");
  const unit = new THREE.Vector3(1, 1, 1);
  return {
    mesh,
    capacity,
    set(index, x, y, z, yaw, pitch, roll, paint, head, brake) {
      position.set(x, y, z);
      euler.set(pitch, yaw, roll);
      quaternion.setFromEuler(euler);
      matrix.compose(position, quaternion, unit);
      mesh.setMatrixAt(index, matrix);
      paint.toArray(colorAttribute.array, index * 3);
      lightsAttribute.array[index * 2] = head;
      lightsAttribute.array[index * 2 + 1] = brake;
    },
    commit(count) {
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
      colorAttribute.needsUpdate = true;
      lightsAttribute.needsUpdate = true;
    },
  };
}
