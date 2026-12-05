import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";

// Car binds keyboard listeners on construction; give it inert ones outside the browser.
globalThis.addEventListener ??= () => {};
globalThis.document ??= { addEventListener: () => {} };
const { Car, GROUND_COLLISION_GROUPS } = await import("../client/car.js");

const config = JSON.parse(readFileSync(new URL("../public/config/game.json", import.meta.url), "utf8")).car;
await RAPIER.init();
const STEP = 1 / 60;

function createCar(groundHeight = () => 0) {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  // Like the game's terrain colliders: in the ground group, which the car's body ignores.
  world.createCollider(RAPIER.ColliderDesc.cuboid(5000, 0.05, 5000).setTranslation(0, -0.05, 0).setFriction(0)
    .setCollisionGroups(GROUND_COLLISION_GROUPS));
  const car = new Car(new THREE.Scene(), world, { x: 0, z: 0, heading: 0 }, config, groundHeight);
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
  return { car, run, speed, world };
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

test("a handbrake flick at roundabout speed swings the rear out without a spin, and the car straightens when released", () => {
  const { car, run } = createCar();
  run(2.3, ["KeyW"]); // ~40 km/h
  run(0.35, ["KeyA", "Space"]);
  const angles = [];
  run(1.5, ["KeyW", "KeyA"], () => angles.push(Math.abs(car.slipAngle)));
  assert.ok(Math.max(...angles) > 0.3, `drift angle only ${Math.max(...angles).toFixed(2)} rad`);
  assert.ok(Math.max(...angles) < 1.1, `spins out (${Math.max(...angles).toFixed(2)} rad)`);
  let recovered = null;
  run(3, [], (time) => {
    if (recovered === null && Math.abs(car.slipAngle) < 0.05 && Math.abs(car.body.angvel().y) < 0.1) recovered = time;
  });
  assert.ok(recovered !== null && recovered < 1.5, `straightens out after ${recovered?.toFixed(2)} s`);
});

test("full throttle in a tight turn breaks the rear loose; the stability assist keeps it small", () => {
  const peakSlip = (stability) => {
    const { car, run } = createCar();
    car.assists.stability = stability;
    run(1.7, ["KeyW"]); // ~30 km/h
    run(0.3, ["KeyA"]);
    let peak = 0;
    run(3, ["KeyW", "KeyA"], () => { peak = Math.max(peak, Math.abs(car.slipAngle)); });
    run(3, ["KeyW"]);
    assert.ok(Math.abs(car.slipAngle) < 0.05, "does not straighten out on the throttle");
    return peak;
  };
  const free = peakSlip(false);
  const assisted = peakSlip(true);
  assert.ok(free > 0.4, `power oversteer only ${free.toFixed(2)} rad`);
  assert.ok(assisted < free * 0.6, `with ESP ${assisted.toFixed(2)} vs ${free.toFixed(2)} rad`);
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

// Heading 0 drives towards -z.
test("an uneven road costs little speed; a washboard makes the wheels hop but does not throw the car about", () => {
  const flat = createCar();
  flat.run(6, ["KeyW"]);
  const uneven = createCar((x, z) => 0.02 * Math.sin(z * 0.9) + 0.012 * Math.sin(x * 1.7 + z * 0.4));
  uneven.run(6, ["KeyW"]);
  assert.ok(uneven.speed() > flat.speed() * 0.95, `${(uneven.speed() * 3.6).toFixed(0)} vs ${(flat.speed() * 3.6).toFixed(0)} km/h`);

  const washboard = createCar((x, z) => 0.06 * Math.sin(z * 2.1) + 0.04 * Math.sin(x * 3.7));
  let lowest = Infinity;
  let highest = -Infinity;
  washboard.run(6, ["KeyW"], () => {
    const y = washboard.car.body.translation().y;
    lowest = Math.min(lowest, y);
    highest = Math.max(highest, y);
  });
  assert.ok(washboard.speed() > flat.speed() * 0.7, `${(washboard.speed() * 3.6).toFixed(0)} vs ${(flat.speed() * 3.6).toFixed(0)} km/h`);
  assert.ok(lowest > 0.3 && highest < 0.9, `body between ${lowest.toFixed(2)} and ${highest.toFixed(2)} m`);
  assert.ok(Math.abs(washboard.car.body.angvel().y) < 0.2, "the bumps turn the car");
});

test("ABS stops shorter than locked wheels, and the body dives under braking", () => {
  const stop = (abs) => {
    const { car, run, speed } = createCar();
    car.assists.abs = abs;
    run(20, ["KeyW"], () => speed() > 100 / 3.6);
    const start = car.body.translation();
    let dive = 0;
    let locked = 0;
    run(8, ["KeyS"], () => {
      dive = Math.min(dive, car.pitch);
      if (speed() > 5) locked = Math.max(locked, car.wheelState.filter((wheel) => wheel.spin === 0).length);
      return speed() < 0.2;
    });
    const end = car.body.translation();
    return { distance: Math.hypot(end.x - start.x, end.z - start.z), dive, locked };
  };
  const withAbs = stop(true);
  const without = stop(false);
  assert.ok(withAbs.distance > 34 && withAbs.distance < 48, `100–0 km/h with ABS in ${withAbs.distance.toFixed(1)} m`);
  assert.ok(without.distance > withAbs.distance * 1.08, `locked ${without.distance.toFixed(1)} vs ABS ${withAbs.distance.toFixed(1)} m`);
  assert.equal(without.locked, 4, "without ABS the wheels lock");
  assert.ok(withAbs.dive < -0.01, `nose dives ${withAbs.dive.toFixed(3)} rad`);
});

test("in a steady turn the body rolls outwards and the load moves onto the outer wheels", () => {
  const { car, run } = createCar();
  car.assists.speedLimit = 60;
  run(10, ["KeyW"]);
  run(4, ["KeyW", "KeyA"]);
  const [frontLeft, frontRight, rearLeft, rearRight] = car.wheelState.map((wheel) => wheel.load);
  // Turning left: the right (outer) side goes down, the left side up.
  assert.ok(car.roll > 0.02 && car.roll < 0.09, `roll ${car.roll.toFixed(3)} rad`);
  assert.ok(frontRight > frontLeft * 1.8 && rearRight > rearLeft * 1.5, `loads ${[frontLeft, frontRight, rearLeft, rearRight].map(Math.round)}`);
  // The loads carry the car: their sum is its weight (plus the wheels').
  const total = frontLeft + frontRight + rearLeft + rearRight;
  assert.ok(Math.abs(total - config.mass * 9.81) < config.mass * 9.81 * 0.05, `total load ${total.toFixed(0)} N`);
});

test("the car climbs a grade slower, follows it up and holds on it when stopped", () => {
  const flat = createCar();
  flat.run(5, ["KeyW"]);
  const grade = 0.08;
  const hill = createCar((x, z) => -z * grade);
  hill.run(5, ["KeyW"]);
  const position = hill.car.body.translation();
  assert.ok(hill.speed() < flat.speed() * 0.97, "uphill is no slower");
  assert.ok(Math.abs(position.y - (-position.z * grade + hill.car.rideHeight)) < 0.15, "the body follows the slope");
  assert.ok(hill.car.surfacePitch > 0.07, "nose up on the way up");
  hill.run(6, ["KeyS"], () => hill.speed() < 0.2);
  hill.run(3, []);
  assert.ok(hill.speed() < 0.3, "auto hold on the slope");
});

test("a step or a wall of earth stops the car, a kerb does not", () => {
  const wall = createCar((x, z) => (z < -20 ? 1.2 : 0));
  wall.run(6, ["KeyW"]);
  const stopped = wall.car.body.translation();
  assert.ok(stopped.z > -20, `drove into the step to z = ${stopped.z.toFixed(1)}`);
  assert.ok(stopped.y < 1, "and did not climb it");
  const kerb = createCar((x, z) => (z < -20 ? 0.12 : 0));
  kerb.run(6, ["KeyW"]);
  assert.ok(kerb.car.body.translation().z < -40, "a kerb is driven over");
  assert.ok(Math.abs(kerb.car.body.translation().y - 0.12 - kerb.car.rideHeight) < 0.1);
});

test("over a sharp crest the car leaves the ground and lands again", () => {
  // Level, then falling away at 30 % from z = -40.
  const crest = createCar((x, z) => (z < -40 ? (z + 40) * 0.3 : 0));
  let airborne = false;
  crest.run(8, ["KeyW"], () => {
    const { y, z } = crest.car.body.translation();
    const ground = z < -40 ? (z + 40) * 0.3 : 0;
    if (y - crest.car.rideHeight - ground > 0.3) airborne = true;
  });
  const { y, z } = crest.car.body.translation();
  assert.ok(airborne, "never left the ground");
  assert.ok(Math.abs(y - crest.car.rideHeight - (z + 40) * 0.3) < 0.2, "landed on the slope");
});

test("walls (buildings, railings) still stop the car; the ground colliders do not", () => {
  const { car, run, world } = createCar();
  // A wall across the road 30 m ahead, in the default (wall) collision groups.
  world.createCollider(RAPIER.ColliderDesc.cuboid(10, 3, 0.5).setTranslation(0, 3, -30));
  run(8, ["KeyW"]);
  const { z } = car.body.translation();
  assert.ok(z > -30 + 0.5 && z < -25, `car at z = ${z.toFixed(1)}`);
});
