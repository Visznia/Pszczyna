import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";

// The camera module listens on the window; Node has none.
globalThis.addEventListener ??= () => {};
const { FreeCamera } = await import("../client/camera.js");

function freeCamera() {
  const element = { addEventListener() {} };
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 10, 0);
  const free = new FreeCamera(element, camera);
  free.enable();
  return free;
}

function fly(free, keys, seconds) {
  free.keys = new Set(keys);
  for (let t = 0; t < seconds; t += 1 / 60) free.update(1 / 60);
}

test("the free camera flies where it looks and keeps above the ground", () => {
  const free = freeCamera();
  // Looking north (-z), level: W moves along -z only.
  fly(free, ["KeyW"], 2);
  const { position } = free.camera;
  assert.ok(position.z < -20, `moved ${position.z}`);
  assert.ok(Math.abs(position.x) < 1e-6 && Math.abs(position.y - 10) < 1e-6);

  // Turned 90° left (yaw +π/2 looks west, -x); D strafes to the right of that (north).
  free.yaw = Math.PI / 2;
  const before = position.clone();
  fly(free, ["KeyD"], 1);
  assert.ok(position.z < before.z - 5 && Math.abs(position.x - before.x) < 0.5);

  // Shift is faster; Q descends but stops half a metre above the ground.
  free.groundHeight = () => 4;
  fly(free, ["KeyQ", "ShiftLeft"], 3);
  assert.ok(Math.abs(position.y - 4.5) < 1e-6, `y ${position.y}`);
});

test("the free camera starts looking the way the camera already looked", () => {
  const free = freeCamera();
  free.camera.lookAt(10, 10, 0);
  free.enable();
  fly(free, [], 0.1);
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(free.camera.quaternion);
  assert.ok(forward.x > 0.99, `forward ${forward.toArray()}`);
});
