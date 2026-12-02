import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { GameWorld, impostorBounds } from "../client/world.js";
import { sunDirection } from "../client/environment.js";
import { applyMaterialShader } from "../client/materialShaders.js";
import { createSceneDeserializer, serializeScene } from "../client/sceneTransfer.js";

test("the sun rises in the east, culminates in the south and sets in the west", () => {
  const morning = sunDirection(7);
  const noon = sunDirection(12);
  const evening = sunDirection(17);
  const midnight = sunDirection(0);
  // Local axes: x = east, z = south.
  assert.ok(morning.x > 0.5 && morning.y > 0);
  assert.ok(noon.z > 0 && Math.abs(noon.x) < 1e-9 && noon.y > 0.8);
  assert.ok(evening.x < -0.5 && evening.y > 0);
  assert.ok(midnight.y < 0);
  assert.ok(Math.abs(noon.length() - 1) < 1e-9);
});

test("facade walls face outwards, carry facade attributes and the door wall flag", () => {
  const world = new GameWorld(null, null, {});
  world.origin = { lon: 0, lat: 0 };
  const footprint = [{ x: 0, z: 0 }, { x: 0, z: 10 }, { x: 20, z: 10 }, { x: 20, z: 0 }];
  const geometry = world.buildWallGeometry(footprint, { id: 7, height: 9 }, 0xd9cfb8, "house");
  const position = geometry.attributes.position;
  const normal = geometry.attributes.normal;
  assert.equal(position.count, 4 * 6);
  for (let index = 0; index < position.count; index++) {
    const outward = (position.getX(index) - 10) * normal.getX(index) + (position.getZ(index) - 5) * normal.getZ(index);
    assert.ok(outward > 0, `wall vertex ${index} faces inwards`);
  }
  // Triangle winding agrees with the normal (front faces are the outside).
  const a = new THREE.Vector3().fromBufferAttribute(position, 0);
  const b = new THREE.Vector3().fromBufferAttribute(position, 1);
  const c = new THREE.Vector3().fromBufferAttribute(position, 2);
  const face = b.sub(a).cross(c.sub(a)).normalize();
  assert.ok(face.dot(new THREE.Vector3().fromBufferAttribute(normal, 0)) > 0.99);

  const facade = geometry.attributes.facade;
  const flags = new Set();
  for (let index = 0; index < facade.count; index++) flags.add(facade.getW(index));
  // Plaster (0) + windows (4), one of the walls also has the door (8).
  assert.deepEqual([...flags].sort((x, y) => x - y), [4, 12]);
  assert.equal(geometry.attributes.windowParams.getW(0), 9);
});

test("impostor cards cover the model from every angle", () => {
  const box = new THREE.BoxGeometry(2, 6, 4).translate(0, 3, 0);
  const bounds = impostorBounds([{ geometry: box }]);
  assert.ok(Math.abs(bounds.width - 2 * Math.hypot(1, 2)) < 1e-6);
  assert.equal(bounds.height, 6);
  assert.equal(bounds.centerY, 3);
});

test("material shader names survive the trip from the worker", async () => {
  const material = new THREE.MeshStandardMaterial({ color: 0x777777 });
  material.userData.shader = "wet";
  const scene = new THREE.Group();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material));
  const detail = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  detail.userData.detail = true;
  scene.add(detail);
  const { payload } = serializeScene(scene);
  const group = await createSceneDeserializer({ textures: {}, resolveShared: null })(payload);
  const [mesh, detailMesh] = group.children;
  assert.equal(mesh.material.userData.shader, "wet");
  assert.equal(typeof mesh.material.onBeforeCompile, "function");
  assert.deepEqual(group.userData.detailObjects, [detailMesh]);
  // Installing twice is a no-op (cached programs stay valid).
  const hook = mesh.material.onBeforeCompile;
  applyMaterialShader(mesh.material);
  assert.equal(mesh.material.onBeforeCompile, hook);
});
