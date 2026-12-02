import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";

// Car binds keyboard listeners on construction; give it inert ones outside the browser.
globalThis.addEventListener ??= () => {};
globalThis.document ??= { addEventListener: () => {} };
const { Car } = await import("../client/car.js");

const config = JSON.parse(readFileSync(new URL("../public/config/game.json", import.meta.url), "utf8")).car;
await RAPIER.init();
const STEP = 1 / 60;

function createCar() {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.createCollider(RAPIER.ColliderDesc.cuboid(5000, 0.05, 5000).setTranslation(0, -0.05, 0).setFriction(0));
  const car = new Car(new THREE.Scene(), world, { x: 0, z: 0, heading: 0 }, config);
  car.modelReady.catch(() => {}); // no GLB loading in Node
  const run = (seconds, keys, sample) => {
    car.keys.clear();
    for (const key of keys) car.keys.add(key);
    for (let time = 0; time < seconds; time += STEP) {
      car.savePreviousState();
      car.update(STEP);
      world.step();
      if (sample?.(time) === true) break;
    }
    car.sync(1);
  };
  const speed = () => {
    const velocity = car.body.linvel();
    return Math.hypot(velocity.x, velocity.z);
  };
  run(0.5, []); // settle on the ground
  return { car, run, speed };
}

test("engine power gives a plausible 0–100 km/h time and a top speed below the limit", () => {
  const { run, speed } = createCar();
  let reached100 = null;
  run(40, ["KeyW"], (time) => {
    if (reached100 === null && speed() >= 100 / 3.6) reached100 = time;
  });
  assert.ok(reached100 > 6 && reached100 < 14, `0–100 km/h in ${reached100?.toFixed(1)} s`);
  const top = speed() * 3.6;
  assert.ok(top > 120 && top <= config.maxSpeed * 3.6 + 1, `top speed ${top.toFixed(0)} km/h`);
});

test("brakes stop the car from 50 km/h within a realistic distance and never reverse it", () => {
  const { car, run, speed } = createCar();
  run(20, ["KeyW"], () => speed() > 50 / 3.6);
  const start = car.body.translation();
  const from = speed();
  run(6, ["KeyS"], () => speed() < 0.2);
  const end = car.body.translation();
  const distance = Math.hypot(end.x - start.x, end.z - start.z);
  assert.ok(from > 11, `braking from ${(from * 3.6).toFixed(0)} km/h`);
  assert.ok(distance > 8 && distance < 25, `braking distance ${distance.toFixed(1)} m`);
  assert.ok(speed() < 0.5);
  // Holding S once stopped switches to reverse.
  run(1, ["KeyS"]);
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(car.object.quaternion);
  const velocity = car.body.linvel();
  assert.ok(velocity.x * forward.x + velocity.z * forward.z < 0);
});

test("steady cornering converges without oscillating, and turns left on A", () => {
  const { car, run, speed } = createCar();
  run(4, ["KeyW"]);
  const yawRates = [];
  run(4, ["KeyW", "KeyA"], () => yawRates.push(car.body.angvel().y));
  const settled = yawRates.slice(-60);
  const mean = settled.reduce((sum, value) => sum + value, 0) / settled.length;
  const spread = Math.max(...settled) - Math.min(...settled);
  assert.ok(mean > 0.1, `yaw rate ${mean.toFixed(2)} rad/s (positive = left)`);
  assert.ok(spread < 0.15, `yaw rate oscillates by ${spread.toFixed(2)} rad/s`);
  // Lateral acceleration stays within tyre grip.
  assert.ok(Math.abs(mean * speed()) < (config.tireFriction ?? 1) * 9.81 * 1.15);
});

test("handbrake turn makes the rear slide (large slip angle) and the car stays controllable", () => {
  const { car, run } = createCar();
  run(5, ["KeyW"]);
  let maxSlip = 0;
  run(0.8, ["KeyA", "Space"], () => {
    maxSlip = Math.max(maxSlip, Math.abs(car.slipAngle));
  });
  run(5, []);
  assert.ok(maxSlip > 0.15, `slip angle ${maxSlip.toFixed(2)} rad`);
  assert.ok(Math.abs(car.body.angvel().y) < 0.3, "car keeps spinning after the handbrake");
});

test("reverse is slow and steering in reverse turns the expected way", () => {
  const { car, run, speed } = createCar();
  run(4, ["KeyS"]);
  assert.ok(speed() <= (config.reverseSpeedLimit ?? 5.5) + 0.2);
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(car.object.quaternion);
  const velocity = car.body.linvel();
  assert.ok(velocity.x * forward.x + velocity.z * forward.z < 0);
  run(1, ["KeyS", "KeyA"]);
  // Bicycle model in reverse: steering left turns the car clockwise (negative yaw).
  assert.ok(car.body.angvel().y < 0);
});

test("driving options from the settings: speed limiter, engine power and stability assist", () => {
  const limited = createCar();
  limited.car.assists.speedLimit = 50;
  limited.run(20, ["KeyW"]);
  assert.ok(limited.speed() * 3.6 <= 51, `limiter lets ${(limited.speed() * 3.6).toFixed(0)} km/h through`);

  const timeTo80 = (power) => {
    const { car, run, speed } = createCar();
    car.assists.power = power;
    let reached = null;
    run(20, ["KeyW"], (time) => {
      if (speed() >= 80 / 3.6) {
        reached = time;
        return true;
      }
    });
    return reached;
  };
  assert.ok(timeTo80(2) < timeTo80(1) * 0.8);

  // Low grip at speed: without the assist the car rotates further than with it.
  const yawAfterSwerve = (stability) => {
    const { car, run } = createCar();
    car.assists.grip = 0.6;
    car.assists.stability = stability;
    run(6, ["KeyW"]);
    run(0.6, ["KeyW", "KeyA"]);
    run(0.6, ["KeyW", "KeyD"]);
    let peak = 0;
    run(1.5, ["KeyW"], () => { peak = Math.max(peak, Math.abs(car.slipAngle)); });
    return peak;
  };
  const withAssist = yawAfterSwerve(true);
  const without = yawAfterSwerve(false);
  assert.ok(withAssist < without, "stability assist does not reduce sliding");
});
