import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

function createContactShadowTexture() {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5) / size * 2 - 1;
      const dy = (y + 0.5) / size * 2 - 1;
      const alpha = Math.max(0, 1 - Math.hypot(dx, dy));
      const offset = (y * size + x) * 4;
      data[offset] = 0;
      data[offset + 1] = 0;
      data[offset + 2] = 0;
      data[offset + 3] = Math.round(alpha * alpha * 190);
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

//const vehicleModelUrl = new URL("../models/vehicles/yellow-cab.glb", import.meta.url).href;
const vehicleModelUrl = new URL("../models/vehicles/sline.glb", import.meta.url).href;

// Rapier collision groups (membership << 16 | filter). The ground (terrain heightfields,
// bridge decks) is not collided with: the car stands on the surface height through its
// suspension, so the box of its body never catches on a terrain edge, a seam between a deck
// and the road or a bump. It does collide with walls (buildings, railings: default groups).
const GROUP_GROUND = 0x0001;
const GROUP_WALL = 0x0002;
const GROUP_CAR = 0x0004;
export const GROUND_COLLISION_GROUPS = (GROUP_GROUND << 16) | (0xffff & ~GROUP_CAR);
export const CAR_COLLISION_GROUPS = (GROUP_CAR << 16) | GROUP_WALL;
// Ground steeper than this (rise per metre) in the direction of travel stops the car like a
// wall (an embankment, a retaining wall, the edge of a deck), as does a step higher than
// MAX_STEP above its wheels.
// game.json car.maxClimb / car.maxStep override them (read in the constructor).
const MAX_CLIMB_DEFAULT = 0.7;
const MAX_STEP_DEFAULT = 0.45;

export class Car {
  /**
   * `groundHeight(x, z, nearY)` is the height of the road or ground (terrain), 0 on a flat map;
   * `nearY` (the car's height) picks between a bridge deck and the road beneath it.
   */
  constructor(scene, physics, spawn, config = {}, groundHeight = () => 0) {
    this.scene = scene;
    this.physics = physics;
    this.config = config;
    this.groundHeight = groundHeight;
    this.keys = new Set();
    this.steeringAngle = 0;
    /**
     * Player-adjustable driving options (settings panel). Multipliers scale the values from
     * game.json; `speedLimit` is km/h (0 = off); `handbrakeSlide` 0…1 is how hard the
     * handbrake grips the rear wheels (from slowing them to locking them); `abs` keeps braked
     * wheels from locking; `stability` turns on the ESP-style assist; `countersteer` 0…1
     * turns the front wheels into a slide by themselves and guards against spinning out;
     * `driveBias` 0…1 is the share of the engine's force on the rear wheels.
     */
    this.assists = {
      power: 1,
      grip: 1,
      brakes: 1,
      steering: 1,
      steeringReturn: 1,
      handbrakeSlide: 1 - (config.handbrakeRearGrip ?? 0.3),
      stability: false,
      abs: true,
      countersteer: config.countersteerAssist ?? 1,
      driveBias: config.rearDriveShare ?? 0.85,
      speedLimit: 0,
      bodyMotion: 1,
    };
    // Height of the body's centre above the road when the suspension is at rest; the visible
    // car is drawn this much lower (at the wheels' contact).
    this.rideHeight = config.rideHeight ?? 0.55;
    this.resetPosition = new THREE.Vector3(spawn.x, groundHeight(spawn.x, spawn.z) + this.rideHeight + 0.1, spawn.z);
    this.resetHeading = spawn.heading ?? 0;
    this.position = new THREE.Vector3();
    this.object = new THREE.Group();
    this.object.rotation.y = 0;
    this.scene.add(this.object);
    this.resetSuspension();
    this.modelReady = this.createModel();
    this.createRigidBody();
    this.bindControls();
  }

  /** Headlights fade in with darkness (0 = day, 1 = night); beams stay on at dusk and in fog. */
  setLights(amount) {
    if (!this.lights) return;
    for (const beam of this.lights.beams) beam.intensity = 70 * amount;
    for (const lamp of this.lights.lamps) lamp.emissiveIntensity = 0.6 + amount * 6;
    for (const tail of this.lights.tails) tail.emissiveIntensity = 1.2 + amount * 2.5;
  }

  async createModel() {
    const headlightGeometry = new THREE.CylinderGeometry(0.11, 0.11, 0.055, 16);
    headlightGeometry.rotateZ(Math.PI / 2);
    this.lights = { lamps: [], beams: [], tails: [] };
    for (const x of [-0.62, 0.62]) {
      const lamp = new THREE.Mesh(
        headlightGeometry,
        new THREE.MeshStandardMaterial({
          color: 0xfff7d5,
          emissive: 0xffdba0,
          emissiveIntensity: 2.5,
          roughness: 0.18,
        })
      );
      lamp.position.set(x, 0.42, -1.94);
      lamp.rotation.z = Math.PI / 2;
      this.object.add(lamp);
      this.lights.lamps.push(lamp.material);

      const light = new THREE.SpotLight(0xffe8b7, 32, 42, Math.PI / 7, 0.48, 1.35);
      light.position.set(x, 0.48, -1.82);
      const target = new THREE.Object3D();
      target.position.set(x, -0.12, -12);
      this.object.add(light);
      this.object.add(target);
      light.target = target;
      this.lights.beams.push(light);
    }

    for (const x of [-0.68, 0.68]) {
      const tailLight = new THREE.Mesh(
        new THREE.BoxGeometry(0.24, 0.12, 0.035),
        new THREE.MeshStandardMaterial({
          color: 0x9e1d20,
          emissive: 0xff2028,
          emissiveIntensity: 1.8,
          roughness: 0.25,
        })
      );
      tailLight.position.set(x, 0.48, 1.92);
      this.object.add(tailLight);
      this.lights.tails.push(tailLight.material);
    }

    const contactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(4.2, 5.8),
      new THREE.MeshBasicMaterial({
        map: createContactShadowTexture(),
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      })
    );
    contactShadow.rotation.x = -Math.PI / 2;
    contactShadow.position.y = 0.16;
    contactShadow.renderOrder = 10;
    this.object.add(contactShadow);

    const gltf = await new GLTFLoader().loadAsync(vehicleModelUrl);
    this.vehicleModel = new THREE.Group();
    this.vehicleModel.rotation.y = Math.PI;
    this.vehicleModel.position.y = -0.04;
    this.vehicleModel.add(gltf.scene);
    // Body pitch and roll from the suspension (the physics collider stays level).
    this.tilt = new THREE.Group();
    this.tilt.add(this.vehicleModel);
    gltf.scene.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
    this.object.add(this.tilt);
    this.steeringNodes = ["steer-fr", "steer-fl"]
      .map((name) => gltf.scene.getObjectByName(name))
      .filter(Boolean);
    // In the order of wheelState (front left, front right, rear left, rear right).
    this.wheels = ["wheel-fl", "wheel-fr", "wheel-rl", "wheel-rr"]
      .map((name) => gltf.scene.getObjectByName(name));
  }

  createRigidBody() {
    const collider = this.config.collider ?? {};
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(this.resetPosition.x, this.resetPosition.y, this.resetPosition.z)
      // Drag and rolling resistance are modelled in update(); no extra damping by default.
      .setLinearDamping(this.config.linearDamping ?? 0)
      // Yaw is integrated by the tyre model; Rapier's damping would fight it.
      .setAngularDamping(this.config.angularDamping ?? 0)
      .setRotation({ x: 0, y: Math.sin(this.resetHeading / 2), z: 0, w: Math.cos(this.resetHeading / 2) })
      .setGravityScale(this.config.gravityScale ?? 1.8)
      .setCcdEnabled(true)
      .setCanSleep(false);
    this.body = this.physics.createRigidBody(desc);
    this.body.setEnabledRotations(false, true, false, true);
    // The body box starts above the wheels (kerbs, plinth edges and bumps pass beneath it)
    // and reaches the roof.
    const clearance = collider.groundClearance ?? 0.3;
    const top = collider.height ?? 1.45;
    const halfHeight = (top - clearance) / 2;
    const colliderDesc = RAPIER.ColliderDesc.cuboid(
      collider.halfWidth ?? 0.95,
      halfHeight,
      collider.halfLength ?? 2.1
    )
      .setTranslation(0, clearance + halfHeight - this.rideHeight, 0)
      .setMass(this.config.mass ?? 1250)
      .setRestitution(this.config.linearRestitution ?? 0.05)
      .setFriction(this.config.friction ?? 0.9)
      .setCollisionGroups(CAR_COLLISION_GROUPS);
    this.physics.createCollider(colliderDesc, this.body);
  }

  bindControls() {
    // Typing in the settings panel or the OSM editor must not drive the car
    // (and Space must still insert a space there).
    const isTypingTarget = (target) => target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    addEventListener("keydown", (event) => {
      if (isTypingTarget(event.target)) return;
      if (["KeyW", "KeyA", "KeyS", "KeyD", "KeyR", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.code)) {
        event.preventDefault();
      }
      this.keys.add(event.code);
      // Not while walking or flying the free camera (controlsEnabled false).
      if (event.code === "KeyR" && !event.repeat && this.controlsEnabled !== false) this.reset();
    });
    addEventListener("keyup", (event) => this.keys.delete(event.code));
    // keyup never arrives when focus leaves the window mid-press; avoid a stuck throttle.
    addEventListener("blur", () => this.keys.clear());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.keys.clear();
    });
  }

  reset() {
    this.steeringAngle = 0;
    this.throttle = 0;
    this.brake = 0;
    this.handbrake = 0;
    this.autoHold = false;
    this.longitudinalAcceleration = 0;
    this.lastGround = undefined;
    this.resetSuspension();
    this.body.setTranslation({ x: this.resetPosition.x, y: this.groundHeight(this.resetPosition.x, this.resetPosition.z) + this.rideHeight + 0.1, z: this.resetPosition.z }, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setRotation(
      { x: 0, y: Math.sin(this.resetHeading / 2), z: 0, w: Math.cos(this.resetHeading / 2) },
      true
    );
    this.keys.clear();
    // Teleports must not be interpolated from the old position.
    this.savePreviousState();
  }

  /** Wheels at rest and the body level on its springs. */
  resetSuspension() {
    const wheelbase = this.config.wheelbase ?? 2.7;
    const front = wheelbase * (this.config.frontAxleShare ?? 0.48);
    const halfTrack = (this.config.track ?? 1.6) / 2;
    this.wheelState = [
      [front, halfTrack], [front, -halfTrack], [front - wheelbase, halfTrack], [front - wheelbase, -halfTrack],
    ].map(([along, side]) => ({
      along, side, front: along > 0,
      spin: 0, steer: 0, load: 0, lastSurface: undefined, absRelease: false,
      height: undefined, heightRate: 0, bodyHeight: 0, bodyRate: 0, suspensionForce: 0,
      compression: 0, compressionRate: 0,
      lateralDeflection: 0, longitudinalDeflection: 0, slipAngle: 0, slipRatio: 0,
      forceForward: 0, forceLateral: 0,
    }));
    this.pitch = 0;
    this.pitchRate = 0;
    this.roll = 0;
    this.rollRate = 0;
    this.surfacePitch = 0;
    this.surfaceRoll = 0;
    this.slipAngle = 0;
    this.wheelspin = false;
    this.tiltAngles?.set(0, 0);
    this.previousTilt?.set(0, 0);
  }

  setSpawn(spawn) {
    if (![spawn.x, spawn.z, spawn.heading].every(Number.isFinite)) {
      throw new Error("Nieprawidłowy punkt startowy pojazdu");
    }
    this.resetPosition.set(spawn.x, this.groundHeight(spawn.x, spawn.z) + this.rideHeight + 0.1, spawn.z);
    this.resetHeading = spawn.heading;
    this.reset();
  }

  /**
   * One fixed physics step of the driving model, integrated in `subSteps` sub-steps (tyres
   * are stiff springs).
   *
   * Four wheels, each on its own suspension (spring with preload, damper, bump stop, and an
   * anti-roll bar per axle) under a sprung body with heave, pitch and roll. The suspension
   * forces are the tyres' loads, so weight shifts forwards under braking, backwards under
   * throttle and outwards in a turn because the body actually dives, squats and rolls.
   *
   * Each wheel spins on its own: drive, brake, rolling-resistance and engine-braking torques
   * against the tyre's longitudinal force. Tyre forces follow a normalized Pacejka curve of
   * the combined slip (slip ratio and slip angle together), scaled by a load-sensitive
   * friction coefficient. Slips come from tyre deflection with a relaxation length, so the
   * tyres also work at walking pace and standstill (no kinematic fallback): the car holds
   * on a slope, creeps, and turns in reverse the right way without special cases.
   *
   * Wheelspin, locked wheels, power oversteer, lift-off oversteer and handbrake slides come
   * out of the model, not out of tuning switches. The ground is a height function: the
   * body's collider never touches it, the suspension holds the car above it, and the
   * grade under the wheels pulls the car downhill.
   */
  update(dt) {
    // Rapier retains accumulated forces between steps; apply only this step's forces.
    this.body.resetForces(true);
    const config = this.config;
    const mass = config.mass ?? 1250;
    const gravity = 9.81;
    const wheelbase = config.wheelbase ?? 2.7;
    const front = wheelbase * (config.frontAxleShare ?? 0.48); // CoM → front axle
    const rear = wheelbase - front; // CoM → rear axle
    const halfTrack = (config.track ?? 1.6) / 2;
    const assists = this.assists;
    const grip = (config.tireFriction ?? 1) * assists.grip;
    const radius = config.wheelRadius ?? 0.32;

    const forwardKey = this.keys.has("KeyW") || this.keys.has("ArrowUp");
    const backwardKey = this.keys.has("KeyS") || this.keys.has("ArrowDown");
    const left = this.keys.has("KeyA") || this.keys.has("ArrowLeft");
    const right = this.keys.has("KeyD") || this.keys.has("ArrowRight");
    const handbrake = this.keys.has("Space");

    let velocity = this.body.linvel();
    const rotation = this.body.rotation();
    const quaternion = new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w);
    const forwardVector = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion);
    forwardVector.y = 0;
    forwardVector.normalize();
    const leftVector = new THREE.Vector3(forwardVector.z, 0, -forwardVector.x);

    // --- the surface under the wheels -----------------------------------------------------------
    const position = this.body.translation();
    const contactY = position.y - this.rideHeight;
    const groundAt = (along, side) => this.groundHeight(
      position.x + forwardVector.x * along + leftVector.x * side,
      position.z + forwardVector.z * along + leftVector.z * side,
      contactY
    );
    // Wheels: front left, front right, rear left, rear right (along: forward of the CoM,
    // side: to the left).
    const wheels = this.wheelState;
    const surface = wheels.map((wheel) => groundAt(wheel.along, wheel.side));
    const [frontLeft, frontRight, rearLeft, rearRight] = surface;
    const ground = Math.max((frontLeft + frontRight + rearLeft + rearRight) / 4, groundAt(0, 0));
    const grade = (frontLeft + frontRight - rearLeft - rearRight) / (2 * wheelbase);
    this.surfacePitch = Math.atan(grade);
    this.surfaceRoll = Math.atan((frontRight + rearRight - frontLeft - rearLeft) / (4 * halfTrack));
    const gravityAcceleration = gravity * this.body.gravityScale();
    let error = ground + this.rideHeight - position.y;
    const MAX_STEP = this.config.maxStep ?? MAX_STEP_DEFAULT;
    const MAX_CLIMB = this.config.maxClimb ?? MAX_CLIMB_DEFAULT;
    if (error > MAX_STEP * 0.8) {
      // Sunk into the road (a step up the wall check let through): stand on it at once.
      const groundSpeed = this.lastGround === undefined ? 0 : THREE.MathUtils.clamp((ground - this.lastGround) / dt, -15, 15);
      this.body.setTranslation({ x: position.x, y: ground + this.rideHeight, z: position.z }, true);
      this.body.setLinvel({ x: velocity.x, y: Math.max(velocity.y, groundSpeed), z: velocity.z }, true);
      velocity = this.body.linvel();
      position.y = ground + this.rideHeight;
      error = 0;
      for (const wheel of wheels) {
        wheel.lastSurface = undefined;
        wheel.height = undefined;
      }
    }
    this.lastGround = ground;
    // How fast the road rises under each wheel (moves the dampers).
    const surfaceRate = surface.map((height, index) => {
      const last = wheels[index].lastSurface;
      wheels[index].lastSurface = height;
      return last === undefined ? 0 : THREE.MathUtils.clamp((height - last) / dt, -15, 15);
    });

    // --- walls in the ground: too steep or too high a step ahead stops the car ----------------
    const horizontal = Math.hypot(velocity.x, velocity.z);
    if (horizontal > 0.05) {
      const dirX = velocity.x / horizontal;
      const dirZ = velocity.z / horizontal;
      // Where the front (or back) bumper is heading, in the direction of travel.
      const reach = Math.abs(dirX * forwardVector.x + dirZ * forwardVector.z) * wheelbase / 2 + 0.9;
      const probe = (distance) => this.groundHeight(position.x + dirX * distance, position.z + dirZ * distance, contactY);
      const near = probe(reach);
      const ahead = probe(reach + 0.5);
      // Where the bumper will be after this step: a step it would run into.
      const run = 0.5 + horizontal * dt;
      const far = probe(reach + run);
      const steep = (ahead - near) / 0.5 > MAX_CLIMB && ahead - contactY > 0.15;
      const step = far - near > MAX_STEP && (far - near) / run > MAX_CLIMB / 2;
      if (steep || step) {
        // Remove the motion into the slope, as a wall contact would (with a little give back).
        const into = velocity.x * dirX + velocity.z * dirZ;
        this.body.setLinvel({ x: velocity.x - dirX * into * 1.1, y: velocity.y, z: velocity.z - dirZ * into * 1.1 }, true);
        velocity = this.body.linvel();
      }
    }
    // Vehicle frame: x forward, y left, yaw rate positive to the left (counter-clockwise).
    const vx = velocity.x * forwardVector.x + velocity.z * forwardVector.z;
    const vy = velocity.x * leftVector.x + velocity.z * leftVector.z;
    const yawRate = this.body.angvel().y;
    const speed = Math.abs(vx);

    // --- pedals ------------------------------------------------------------------------
    // W drives forward or brakes while rolling backwards; S brakes or reverses.
    const braking = (forwardKey && vx < -0.5) || (backwardKey && vx > 0.5);
    const wantsThrottle = !braking && (forwardKey || backwardKey);
    const ramp = (value, target, rise, fall) => {
      const rate = target > value ? rise : fall;
      return value + THREE.MathUtils.clamp(target - value, -rate * dt, rate * dt);
    };
    // Stopped without the pedals, the brakes hold the car until a pedal is pressed (auto hold).
    if (forwardKey || backwardKey) this.autoHold = false;
    else if (Math.hypot(vx, vy) < 0.3) this.autoHold = true;
    const holding = this.autoHold;
    this.throttle = ramp(this.throttle ?? 0, wantsThrottle ? 1 : 0, config.throttleRise ?? 2.5, config.throttleFall ?? 5);
    this.brake = ramp(this.brake ?? 0, braking ? 1 : holding ? 0.5 : 0, config.brakeRise ?? 4, config.brakeFall ?? 8);
    // The handbrake engages quickly and lets go a little slower, so a slide ends smoothly.
    this.handbrake = ramp(this.handbrake ?? 0, handbrake ? 1 : 0, config.handbrakeRise ?? 12, config.handbrakeFall ?? 5);
    const reversing = backwardKey && !braking;

    // Body slip (drift) angle: between where the car points and where it goes.
    const travel = Math.max(Math.abs(vx), 0.5);
    const driftAngle = vx > 0 ? Math.atan2(vy, travel) : 0;

    // --- steering ------------------------------------------------------------------------
    const steeringInput = (left ? 1 : 0) - (right ? 1 : 0);
    const fullLock = config.maxSteeringAngle ?? 0.58;
    const maxSteeringAngle = fullLock / (1 + (speed * speed) / (config.steeringSpeedFalloff ?? 300));
    // Countersteer assist: while the car slides, the front wheels turn towards where the car
    // is going (as self-aligning torque does) and the keys steer relative to that. Up to full
    // lock, since a drift needs more countersteer than the speed-limited angle allows.
    const countersteer = THREE.MathUtils.clamp(assists.countersteer ?? config.countersteerAssist ?? 1, 0, 1);
    const sliding = vx > 0 ? THREE.MathUtils.smoothstep(Math.abs(driftAngle), 0.06, 0.22) : 0;
    const driftLock = Math.max(fullLock, config.countersteerLock ?? 0.75);
    const alignSteer = vx > 0
      ? THREE.MathUtils.clamp(Math.atan2(vy + front * yawRate, travel), -driftLock, driftLock)
      : 0;
    const assistSteer = alignSteer * countersteer * sliding;
    const steerLimit = THREE.MathUtils.lerp(fullLock, driftLock, sliding);
    const targetSteeringAngle = THREE.MathUtils.clamp(
      assistSteer + steeringInput * maxSteeringAngle,
      -steerLimit,
      steerLimit
    );
    // Self-centring is quicker than turning in, as with a real steering rack; in a slide the
    // wheels swing into the countersteer that fast too.
    const centring = steeringInput === 0 ||
      Math.sign(targetSteeringAngle - this.steeringAngle) !== Math.sign(this.steeringAngle);
    const steeringRate = centring
      ? (config.steeringReturnRate ?? 4.5) * assists.steeringReturn * (1 + sliding * countersteer)
      : (config.steeringRate ?? 2.6) * assists.steering * (1 + sliding * countersteer * 0.5);
    this.steeringAngle += THREE.MathUtils.clamp(
      targetSteeringAngle - this.steeringAngle,
      -steeringRate * dt,
      steeringRate * dt
    );
    const steer = this.steeringAngle;
    // Ackermann: the inner front wheel turns tighter than the outer one.
    const tanSteer = Math.tan(steer);
    for (const wheel of wheels) {
      wheel.steer = wheel.front ? Math.atan2(wheelbase * tanSteer, wheelbase - wheel.side * tanSteer) : 0;
    }

    // --- drive and brake torques -------------------------------------------------------------
    const rearDrive = THREE.MathUtils.clamp(assists.driveBias ?? config.rearDriveShare ?? 0.85, 0, 1);
    const shares = wheels.map((wheel) => (wheel.front ? 1 - rearDrive : rearDrive) / 2);
    // Speed of the driven wheels (what the engine turns), m/s at the tread.
    const drivenSpeed = wheels.reduce((sum, wheel, index) => sum + wheel.spin * shares[index], 0) * radius;
    let driveTorque = 0;
    if (this.throttle > 0) {
      if (reversing) {
        const reverseLimit = config.reverseSpeedLimit ?? 5.5;
        driveTorque = -this.throttle * (config.reverseForce ?? 3500) * radius *
          THREE.MathUtils.clamp(reverseLimit + Math.min(vx, drivenSpeed), 0, 1);
      } else {
        const maxSpeed = assists.speedLimit > 0
          ? Math.min(config.maxSpeed ?? 38, assists.speedLimit / 3.6)
          : (config.maxSpeed ?? 38);
        const tread = Math.max(drivenSpeed, vx);
        const force = assists.power *
          Math.min(config.maxDriveForce ?? 7000, (config.enginePower ?? 72000) / Math.max(tread, 0.5));
        driveTorque = this.throttle * force * radius * THREE.MathUtils.clamp((maxSpeed - tread) / 2, 0, 1);
      }
    }
    const engineBraking = this.throttle < 0.05 ? (config.engineBraking ?? 450) * radius : 0;
    const brakeTorque = this.brake * (config.brakeForce ?? 9500) * radius * assists.brakes;
    const brakeBias = config.brakeBiasFront ?? 0.65;
    // handbrakeSlide 0…1: from a handbrake that only slows the car to one that locks the rear.
    const handbrakeTorque = this.handbrake * (config.handbrakeForce ?? 4500) * radius / 2 *
      (0.4 + 1.6 * THREE.MathUtils.clamp(assists.handbrakeSlide ?? 0.7, 0, 1));

    // --- suspension and tyre constants ----------------------------------------------------------
    const subSteps = config.subSteps ?? 8;
    const h = dt / subSteps;
    const frequencyFront = 2 * Math.PI * (config.suspensionFrequency ?? 1.6);
    const frequencyRear = 2 * Math.PI * (config.suspensionFrequencyRear ?? config.suspensionFrequency ?? 1.6);
    const damping = config.suspensionDamping ?? 0.55;
    const bumpTravel = config.suspensionTravel ?? 0.3;
    const antiRollFront = config.antiRollFront ?? 15000;
    const antiRollRear = config.antiRollRear ?? 6000;
    const wheelInertia = config.wheelInertia ?? 1.1;
    const comHeight = config.centerOfMassHeight ?? 0.45;
    const yawInertia = config.yawInertia ?? mass * front * rear;
    const pitchInertia = config.pitchInertia ?? mass * front * rear * 0.9;
    const rollInertia = config.rollInertia ?? 450;
    const lateralShape = config.tireLateralShape ?? 1.4;
    const longitudinalShape = config.tireLongitudinalShape ?? 1.5;
    const lateralPeak = config.tirePeakSlipAngle ?? 0.14;
    const longitudinalPeak = config.tirePeakSlipRatio ?? 0.12;
    const loadSensitivity = config.tireLoadSensitivity ?? 0.12;
    const lateralRelaxation = config.tireRelaxationLateral ?? 0.35;
    const longitudinalRelaxation = config.tireRelaxationLongitudinal ?? 0.15;
    const rollingResistance = config.rollingResistance ?? 0.013;
    const drag = config.dragCoefficient ?? 0.42;
    const nominalLoad = mass * gravityAcceleration / 4;
    // Normalized Pacejka: peak 1 at a normalized slip of 1, sin(C·π/2) of it when sliding.
    const pacejka = (slip, shape) => Math.sin(shape * Math.atan(Math.tan(Math.PI / (2 * shape)) * slip));
    // Each wheel is an unsprung mass between its tyre (a stiff spring on the road) and the
    // suspension spring and damper under the body (the sprung mass).
    const unsprungMass = config.unsprungMass ?? 35;
    const sprungMass = mass - 4 * unsprungMass;
    const tyreStiffness = config.tireStiffness ?? 220000;
    const tyreDamping = config.tireDamping ?? 300;
    const droop = config.suspensionDroop ?? 0.15;
    for (const wheel of wheels) {
      const load = sprungMass * gravityAcceleration * (wheel.front ? rear : front) / (2 * wheelbase);
      const cornerMass = load / gravityAcceleration;
      const frequency = wheel.front ? frequencyFront : frequencyRear;
      wheel.staticLoad = load;
      wheel.stiffness = cornerMass * frequency * frequency;
      wheel.damping = 2 * damping * Math.sqrt(wheel.stiffness * cornerMass);
      wheel.tyreStatic = (load + unsprungMass * gravityAcceleration) / tyreStiffness;
    }
    wheels.forEach((wheel, index) => {
      if (wheel.height !== undefined) return;
      wheel.height = surface[index] - wheel.tyreStatic;
      wheel.heightRate = 0;
    });
    // Slope: gravity along the ground the wheels stand on (the body's forces are level).
    const slopeForward = -mass * gravityAcceleration * Math.sin(this.surfacePitch);
    const slopeLeft = mass * gravityAcceleration * Math.sin(this.surfaceRoll);

    // --- integration ----------------------------------------------------------------------------
    let velocityX = velocity.x;
    let velocityZ = velocity.z;
    let heave = velocity.y;
    let rise = 0;
    let yaw = yawRate;
    let headingX = forwardVector.x;
    let headingZ = forwardVector.z;
    const abs = assists.abs ?? true;
    let contacts = 0;
    for (let stepIndex = 0; stepIndex < subSteps; stepIndex++) {
      const leftX = headingZ;
      const leftZ = -headingX;
      const forwardSpeed = velocityX * headingX + velocityZ * headingZ;
      const sideSpeed = velocityX * leftX + velocityZ * leftZ;
      // Suspension: compression of each corner between the wheel and the body, which heaves,
      // pitches (nose up +) and rolls (left up +).
      const elapsed = stepIndex * h;
      for (let index = 0; index < 4; index++) {
        const wheel = wheels[index];
        wheel.bodyHeight = position.y + rise - this.rideHeight + wheel.along * this.pitch + wheel.side * this.roll;
        wheel.bodyRate = heave + wheel.along * this.pitchRate + wheel.side * this.rollRate;
        wheel.compression = wheel.height + wheel.tyreStatic - wheel.bodyHeight;
        wheel.compressionRate = wheel.heightRate - wheel.bodyRate;
      }
      contacts = 0;
      let bodyLift = 0;
      for (let index = 0; index < 4; index++) {
        const wheel = wheels[index];
        const spring = Math.max(0, wheel.staticLoad + wheel.stiffness * wheel.compression);
        const partner = wheels[index ^ 1];
        const bar = (wheel.front ? antiRollFront : antiRollRear) * (wheel.compression - partner.compression);
        const bump = wheel.compression > bumpTravel ? wheel.stiffness * 10 * (wheel.compression - bumpTravel) : 0;
        wheel.suspensionForce = spring + wheel.damping * wheel.compressionRate + bar + bump;
        bodyLift += wheel.suspensionForce;
        // The tyre carries the wheel on the road (and can leave it over a bump or a crest).
        const road = surface[index] + surfaceRate[index] * elapsed;
        const squash = road - wheel.height;
        wheel.load = squash > 0 ? Math.max(0, tyreStiffness * squash + tyreDamping * (surfaceRate[index] - wheel.heightRate)) : 0;
        if (wheel.load > 0) contacts++;
        wheel.heightRate += ((wheel.load - wheel.suspensionForce) / unsprungMass - gravityAcceleration) * h;
        wheel.height += wheel.heightRate * h;
        // Fully extended, the wheel hangs from the body.
        if (wheel.height + wheel.tyreStatic - wheel.bodyHeight < -droop) {
          wheel.height = wheel.bodyHeight - droop - wheel.tyreStatic;
          wheel.heightRate = Math.max(wheel.heightRate, wheel.bodyRate);
        }
      }

      let forceForward = 0;
      let forceLeft = 0;
      let yawMoment = 0;
      let pitchMoment = 0;
      let rollMoment = 0;
      for (let index = 0; index < 4; index++) {
        const wheel = wheels[index];
        const load = wheel.load;
        pitchMoment += wheel.along * wheel.suspensionForce;
        rollMoment += wheel.side * wheel.suspensionForce;
        // Contact-patch velocity in the wheel's frame.
        const patchForward = forwardSpeed - yaw * wheel.side;
        const patchLeft = sideSpeed + yaw * wheel.along;
        const cos = Math.cos(wheel.steer);
        const sin = Math.sin(wheel.steer);
        const rolling = patchForward * cos + patchLeft * sin;
        const lateral = -patchForward * sin + patchLeft * cos;
        const slipSpeed = wheel.spin * radius - rolling;
        let fx = 0;
        let fy = 0;
        if (load > 0) {
          // Tyre deflection relaxes over its relaxation length as the tyre rolls.
          const roll = Math.abs(rolling);
          wheel.lateralDeflection += (lateral - roll * wheel.lateralDeflection / lateralRelaxation) * h;
          wheel.longitudinalDeflection += (slipSpeed - roll * wheel.longitudinalDeflection / longitudinalRelaxation) * h;
          wheel.lateralDeflection = THREE.MathUtils.clamp(wheel.lateralDeflection, -lateralRelaxation * 4, lateralRelaxation * 4);
          wheel.longitudinalDeflection = THREE.MathUtils.clamp(wheel.longitudinalDeflection, -longitudinalRelaxation * 1.5, longitudinalRelaxation * 1.5);
          const slipAngle = Math.atan(wheel.lateralDeflection / lateralRelaxation);
          const slipRatio = wheel.longitudinalDeflection / longitudinalRelaxation;
          wheel.slipAngle = slipAngle;
          wheel.slipRatio = slipRatio;
          const friction = grip * THREE.MathUtils.clamp(1 - loadSensitivity * (load / nominalLoad - 1), 0.6, 1.3);
          const peak = friction * load;
          const sx = slipRatio / longitudinalPeak;
          const sy = slipAngle / lateralPeak;
          const combined = Math.hypot(sx, sy);
          if (combined > 1e-6) {
            fx = peak * pacejka(combined, longitudinalShape) * sx / combined;
            fy = -peak * pacejka(combined, lateralShape) * sy / combined;
          }
          // At walking pace the deflection springs need damping (rolling no longer relaxes them).
          const slow = 1 - THREE.MathUtils.smoothstep(roll, 1, 4);
          if (slow > 0) {
            const cornerMass = load / gravityAcceleration;
            const stiffnessY = peak * lateralShape * Math.tan(Math.PI / (2 * lateralShape)) / lateralPeak / lateralRelaxation;
            fy -= slow * 1.4 * Math.sqrt(stiffnessY * cornerMass) * lateral;
            fx += slow * 0.2 * (wheelInertia / (radius * radius)) / h * slipSpeed;
          }
          const total = Math.hypot(fx, fy);
          if (total > peak) {
            fx *= peak / total;
            fy *= peak / total;
          }
        } else {
          wheel.lateralDeflection = 0;
          wheel.longitudinalDeflection = 0;
          wheel.slipAngle = 0;
          wheel.slipRatio = 0;
        }
        wheel.forceForward = fx;
        wheel.forceLateral = fy;

        // Wheel spin: drive against the tyre's force, then the friction-like torques (brakes,
        // rolling resistance, engine braking), which can stop the wheel but never reverse it.
        let drive = driveTorque * shares[index];
        if (assists.stability && drive > 0) drive *= 1 - 0.8 * THREE.MathUtils.smoothstep(wheel.slipRatio, 0.12, 0.3);
        wheel.spin += (drive - fx * radius) / wheelInertia * h;
        let brake = brakeTorque * (wheel.front ? brakeBias : 1 - brakeBias) / 2;
        // ABS: a wheel slipping past the tyre's peak gets its brake released until it spins
        // up again, so the tyres brake near their peak and still steer.
        if (abs && brake > 0 && Math.abs(rolling) > 2) {
          if (wheel.slipRatio < -longitudinalPeak * 1.3) wheel.absRelease = true;
          else if (wheel.slipRatio > -longitudinalPeak * 0.8) wheel.absRelease = false;
          if (wheel.absRelease) brake *= 0.15;
        } else {
          wheel.absRelease = false;
        }
        const friction = brake +
          (wheel.front ? 0 : handbrakeTorque) +
          rollingResistance * load * radius +
          engineBraking * shares[index] * Math.min(1, Math.abs(wheel.spin * radius) / 0.5);
        const slowdown = friction / wheelInertia * h;
        wheel.spin = Math.abs(wheel.spin) <= slowdown ? 0 : wheel.spin - Math.sign(wheel.spin) * slowdown;

        // Into the body frame.
        const bodyForward = fx * cos - fy * sin;
        const bodyLeft = fx * sin + fy * cos;
        forceForward += bodyForward;
        forceLeft += bodyLeft;
        yawMoment += wheel.along * bodyLeft - wheel.side * bodyForward;
      }
      // The tyres push at the road, below the centre of mass: the body pitches and rolls.
      pitchMoment += comHeight * forceForward;
      rollMoment += comHeight * forceLeft;

      const planar = Math.hypot(velocityX, velocityZ);
      const accelerationForward = (forceForward + slopeForward) / mass;
      const accelerationLeft = (forceLeft + slopeLeft) / mass;
      velocityX += (headingX * accelerationForward + leftX * accelerationLeft - drag * planar * velocityX / mass) * h;
      velocityZ += (headingZ * accelerationForward + leftZ * accelerationLeft - drag * planar * velocityZ / mass) * h;
      heave += (bodyLift / sprungMass - gravityAcceleration) * h;
      rise += heave * h;
      yaw += (yawMoment / yawInertia) * h;
      this.pitchRate += (pitchMoment / pitchInertia) * h;
      this.rollRate += (rollMoment / rollInertia) * h;
      this.pitch += this.pitchRate * h;
      this.roll += this.rollRate * h;
      const turn = yaw * h;
      const cosTurn = Math.cos(turn);
      const sinTurn = Math.sin(turn);
      // Counter-clockwise from above (yaw positive to the left).
      const nextX = headingX * cosTurn + headingZ * sinTurn;
      headingZ = -headingX * sinTurn + headingZ * cosTurn;
      headingX = nextX;
    }
    const onGround = contacts > 0;

    // Stability assist (ESP): a small slip angle is left alone; past it, the rotation beyond
    // what the steering asks for is braked back. The handbrake overrides it.
    const kinematicYaw = THREE.MathUtils.clamp(
      (vx * tanSteer) / wheelbase,
      -(grip * gravity) / Math.max(speed, 1),
      (grip * gravity) / Math.max(speed, 1)
    );
    if (onGround && assists.stability && this.handbrake < 0.5 && Math.abs(yaw) > Math.abs(kinematicYaw) + 0.05) {
      const strength = THREE.MathUtils.smoothstep(Math.abs(driftAngle), 0.05, 0.16);
      yaw = THREE.MathUtils.lerp(yaw, kinematicYaw, 1 - Math.exp(-dt * 8 * strength));
    }
    // Spin guard (scaled with the countersteer assist): past maxDriftAngle, rotation that would
    // open the drift further is damped, so an overcooked slide does not snap into a spin.
    const guardAngle = config.maxDriftAngle ?? 0.6;
    if (onGround && countersteer > 0 && Math.abs(driftAngle) > guardAngle && yaw * driftAngle < 0) {
      const excess = THREE.MathUtils.clamp((Math.abs(driftAngle) - guardAngle) / 0.35, 0, 1);
      yaw *= 1 - countersteer * excess * (1 - Math.exp(-dt * 10));
    }

    // Hand the result to Rapier as forces (it also resolves walls), the yaw rate directly.
    this.body.setAngvel({ x: 0, y: yaw, z: 0 }, true);
    this.body.addForce({
      x: mass * (velocityX - velocity.x) / dt,
      y: mass * ((heave - velocity.y) / dt + gravityAcceleration),
      z: mass * (velocityZ - velocity.z) / dt,
    }, true);

    // --- state for the visuals, the HUD and the next step -----------------------------------------
    const endForward = velocityX * forwardVector.x + velocityZ * forwardVector.z;
    const endLeft = velocityX * leftVector.x + velocityZ * leftVector.z;
    this.slipAngle = endForward > 2.5 ? Math.atan2(endLeft, Math.max(endForward, 0.5)) : 0;
    this.wheelspin = wheels.some((wheel, index) => shares[index] > 0 && wheel.slipRatio > 0.25);
    this.longitudinalAcceleration = onGround ? wheels.reduce((sum, wheel) => sum + wheel.forceForward, 0) / mass : 0;
    // The visible body leans with the ground; on top of that the suspension's own pitch and
    // roll, scaled by the "body motion" option.
    const motion = assists.bodyMotion ?? 1;
    this.previousTilt ??= new THREE.Vector2();
    this.tiltAngles ??= new THREE.Vector2();
    this.previousTilt.copy(this.tiltAngles);
    this.tiltAngles.set(
      this.surfacePitch + (this.pitch - this.surfacePitch) * motion,
      this.surfaceRoll + (-this.roll - this.surfaceRoll) * motion
    );
    for (let index = 0; index < 4; index++) {
      const node = this.wheels?.[index];
      if (node) node.rotation.x -= wheels[index].spin * dt;
    }
    for (const steeringNode of this.steeringNodes ?? []) {
      steeringNode.rotation.y = this.steeringAngle;
    }
  }


  /** Remembers the body state before a physics step, for interpolation in `sync`. */
  savePreviousState() {
    const position = this.body.translation();
    const rotation = this.body.rotation();
    this.previousPosition ??= new THREE.Vector3();
    this.previousRotation ??= new THREE.Quaternion();
    this.previousPosition.set(position.x, position.y, position.z);
    this.previousRotation.set(rotation.x, rotation.y, rotation.z, rotation.w);
  }

  /**
   * Places the visible car between the last two physics states. Physics runs at a fixed
   * 60 Hz while frames come at the display rate, so without this the car would advance by
   * 0, 1 or 2 steps per frame and visibly judder (as would its shadow and the camera).
   * `alpha` is the fraction of a step left in the accumulator (0..1).
   */
  sync(alpha = 1) {
    const position = this.body.translation();
    const rotation = this.body.rotation();
    if (position.y < this.groundHeight(position.x, position.z, position.y) - 20) {
      this.reset();
      return;
    }
    this.currentPosition ??= new THREE.Vector3();
    this.currentRotation ??= new THREE.Quaternion();
    this.currentPosition.set(position.x, position.y, position.z);
    this.currentRotation.set(rotation.x, rotation.y, rotation.z, rotation.w);
    if (!this.previousPosition) this.savePreviousState();
    this.position.lerpVectors(this.previousPosition, this.currentPosition, alpha);
    this.object.quaternion.slerpQuaternions(this.previousRotation, this.currentRotation, alpha);
    this.object.position.set(this.position.x, this.position.y - this.rideHeight, this.position.z);
    // The collider stays level; the visible body pitches and rolls on the simulated suspension.
    if (this.tiltAngles && this.tilt) {
      const previous = this.previousTilt ?? this.tiltAngles;
      this.tilt.rotation.set(
        THREE.MathUtils.lerp(previous.x, this.tiltAngles.x, alpha),
        0,
        THREE.MathUtils.lerp(previous.y, this.tiltAngles.y, alpha)
      );
    }
  }

  getTelemetry() {
    const velocity = this.body.linvel();
    const speedKmh = Math.hypot(velocity.x, velocity.z) * 3.6;
    // Forward is local -Z; project velocity on it to tell reversing from driving.
    const q = this.body.rotation();
    const forwardX = -2 * (q.x * q.z + q.w * q.y);
    const forwardZ = -(1 - 2 * (q.x * q.x + q.y * q.y));
    const longitudinal = velocity.x * forwardX + velocity.z * forwardZ;
    const gear = speedKmh < 1
      ? "N"
      : longitudinal < 0 ? "R" : speedKmh < 55 ? "D1" : speedKmh < 100 ? "D2" : "D3";
    const driftAngle = this.slipAngle ?? 0;
    return {
      speedKmh,
      gear,
      // Body slip angle in degrees (positive: sliding to the left) and whether it is a drift.
      driftAngle: driftAngle * 180 / Math.PI,
      drifting: Math.abs(driftAngle) > 0.15 && speedKmh > 15,
      yawRate: this.body.angvel().y,
      steering: this.steeringAngle,
      throttle: this.throttle ?? 0,
      handbrake: this.handbrake ?? 0,
      wheelspin: Boolean(this.wheelspin),
    };
  }
}
