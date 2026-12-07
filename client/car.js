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
const MAX_CLIMB = 0.7;
const MAX_STEP = 0.45;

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
     * game.json; `speedLimit` is km/h (0 = off); `handbrakeSlide` 0…1 is how much rear grip
     * the handbrake takes away; `stability` turns on the ESP-style assist; `countersteer` 0…1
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
    // Visual-only body roll and pitch; the physics body stays level.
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
    this.wheels = ["wheel-fl", "wheel-fr", "wheel-rl", "wheel-rr"]
      .map((name) => gltf.scene.getObjectByName(name))
      .filter(Boolean);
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
    this.longitudinalAcceleration = 0;
    this.rearSlip = 0;
    this.bodyRoll = 0;
    this.bodyPitch = 0;
    this.lastGround = undefined;
    this.surfacePitch = 0;
    this.surfaceRoll = 0;
    this.slopePitch = undefined;
    this.slopeRoll = undefined;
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

  setSpawn(spawn) {
    if (![spawn.x, spawn.z, spawn.heading].every(Number.isFinite)) {
      throw new Error("Nieprawidłowy punkt startowy pojazdu");
    }
    this.resetPosition.set(spawn.x, this.groundHeight(spawn.x, spawn.z) + this.rideHeight + 0.1, spawn.z);
    this.resetHeading = spawn.heading;
    this.reset();
  }

  /**
   * One fixed physics step of the driving model.
   *
   * Longitudinal: engine with limited power (force falls off as P / v) and a traction limit,
   * brakes, aerodynamic drag (∝ v²), rolling resistance and engine braking. Throttle and
   * brake ramp in and out instead of switching instantly.
   *
   * Lateral: a bicycle model with tyre slip angles. Each axle's side force follows a tyre
   * curve (rising with the slip angle to a peak of μ·load, then easing down to a sliding
   * level), limited further by what the axle's drive or brake force uses of its grip
   * (friction circle). Load shifts between the axles with acceleration. Together the forces
   * accelerate the car sideways and turn it through the yaw moment and inertia, so it settles
   * into a turn, can under- or oversteer, and drifts: on the handbrake (locked rear), after a
   * lift or a brake in a turn (rear unloaded) or on the throttle (the rear-biased drive eats
   * the rear's side grip). Countersteer assist and a spin guard keep a slide catchable.
   * Below a few m/s slip angles are ill-defined, so the model blends into kinematic steering
   * (v·tanδ / wheelbase).
   *
   * Vertical: the body is held above the surface under its four wheels by a damped spring
   * (suspension) instead of resting on the ground colliders; the grade under the wheels pulls
   * the car downhill. Tyres only push while the wheels touch (not in the air over a crest).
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
    const assists = this.assists;
    const grip = (config.tireFriction ?? 1) * assists.grip;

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

    // --- suspension: the surface under the wheels ---------------------------------------------
    const position = this.body.translation();
    const contactY = position.y - this.rideHeight;
    const halfWheelbase = wheelbase / 2;
    const halfTrack = (config.track ?? 1.6) / 2;
    const groundAt = (along, side) => this.groundHeight(
      position.x + forwardVector.x * along + leftVector.x * side,
      position.z + forwardVector.z * along + leftVector.z * side,
      contactY
    );
    const frontLeft = groundAt(halfWheelbase, halfTrack);
    const frontRight = groundAt(halfWheelbase, -halfTrack);
    const rearLeft = groundAt(-halfWheelbase, halfTrack);
    const rearRight = groundAt(-halfWheelbase, -halfTrack);
    // The body rests on the four wheels; over a crest the middle of the car holds it up.
    const ground = Math.max((frontLeft + frontRight + rearLeft + rearRight) / 4, groundAt(0, 0));
    const grade = (frontLeft + frontRight - rearLeft - rearRight) / (4 * halfWheelbase);
    this.surfacePitch = Math.atan(grade);
    this.surfaceRoll = Math.atan((frontRight + rearRight - frontLeft - rearLeft) / (4 * halfTrack));
    const gravityAcceleration = gravity * this.body.gravityScale();
    const groundSpeed = this.lastGround === undefined ? 0 : THREE.MathUtils.clamp((ground - this.lastGround) / dt, -15, 15);
    this.lastGround = ground;
    let error = ground + this.rideHeight - position.y;
    if (error > MAX_STEP * 0.8) {
      // Sunk into the road (a step up the wall check let through): stand on it at once.
      this.body.setTranslation({ x: position.x, y: ground + this.rideHeight, z: position.z }, true);
      this.body.setLinvel({ x: velocity.x, y: Math.max(velocity.y, groundSpeed), z: velocity.z }, true);
      velocity = this.body.linvel();
      error = 0;
    }
    // Wheels on the ground while the body is within the suspension's droop: they follow small
    // bumps on their own, so a bumpy road does not cost grip.
    const onGround = error > -(config.suspensionTravel ?? 0.3);
    let lift = 0;
    if (onGround) {
      const omega = 2 * Math.PI * (config.suspensionFrequency ?? 1.6);
      const zeta = config.suspensionDamping ?? 0.8;
      lift = Math.max(0, mass * (gravityAcceleration + omega * omega * error + 2 * zeta * omega * (groundSpeed - velocity.y)));
    }

    // --- walls in the ground: too steep or too high a step ahead stops the car ----------------
    const horizontal = Math.hypot(velocity.x, velocity.z);
    if (horizontal > 0.05) {
      const dirX = velocity.x / horizontal;
      const dirZ = velocity.z / horizontal;
      // Where the front (or back) bumper is heading, in the direction of travel.
      const reach = Math.abs(dirX * forwardVector.x + dirZ * forwardVector.z) * halfWheelbase + 0.9;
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
    let yawRate = this.body.angvel().y;
    const speed = Math.abs(vx);

    // --- pedals ------------------------------------------------------------------------
    // W drives forward or brakes while rolling backwards; S brakes or reverses.
    const braking = (forwardKey && vx < -0.5) || (backwardKey && vx > 0.5);
    const wantsThrottle = !braking && (forwardKey || backwardKey);
    const ramp = (value, target, rise, fall) => {
      const rate = target > value ? rise : fall;
      return value + THREE.MathUtils.clamp(target - value, -rate * dt, rate * dt);
    };
    this.throttle = ramp(this.throttle ?? 0, wantsThrottle ? 1 : 0, config.throttleRise ?? 2.5, config.throttleFall ?? 5);
    this.brake = ramp(this.brake ?? 0, braking ? 1 : 0, config.brakeRise ?? 4, config.brakeFall ?? 8);
    const reversing = backwardKey && !braking;

    // --- longitudinal forces --------------------------------------------------------------
    let drive = 0;
    if (this.throttle > 0) {
      if (reversing) {
        const reverseLimit = config.reverseSpeedLimit ?? 5.5;
        drive = -this.throttle * (config.reverseForce ?? 3500) * THREE.MathUtils.clamp(reverseLimit + vx, 0, 1);
      } else {
        const maxSpeed = assists.speedLimit > 0
          ? Math.min(config.maxSpeed ?? 38, assists.speedLimit / 3.6)
          : (config.maxSpeed ?? 38);
        const engineForce = assists.power *
          Math.min(config.maxDriveForce ?? 7000, (config.enginePower ?? 72000) / Math.max(vx, 0.5));
        drive = this.throttle * engineForce * THREE.MathUtils.clamp((maxSpeed - vx) / 2, 0, 1);
      }
    }
    // Body slip (drift) angle: between where the car points and where it goes.
    const travel = Math.max(Math.abs(vx), 0.5);
    const driftAngle = vx > 0 ? Math.atan2(vy, travel) : 0;
    // Traction control (part of the stability assist): less power once the car slides.
    if (assists.stability && drive > 0) {
      drive *= 1 - 0.6 * THREE.MathUtils.smoothstep(Math.abs(driftAngle), 0.12, 0.3);
    }
    const direction = Math.sign(vx);
    const rolling = Math.min(1, speed / 0.5);
    let resist = -direction * (
      (config.dragCoefficient ?? 0.42) * vx * vx +
      (config.rollingResistance ?? 0.013) * mass * gravity * rolling +
      (this.throttle < 0.05 ? (config.engineBraking ?? 450) * rolling : 0)
    );
    // The handbrake engages quickly and lets go a little slower, so a slide ends smoothly.
    this.handbrake = ramp(this.handbrake ?? 0, handbrake ? 1 : 0, config.handbrakeRise ?? 12, config.handbrakeFall ?? 5);
    let brakeForce = -direction * this.brake * (config.brakeForce ?? 9500) * assists.brakes;
    let handbrakeForce = -direction * (config.handbrakeForce ?? 4500) * rolling * this.handbrake;
    // Brakes and resistance only slow the car down, they never push it backwards.
    const stopping = brakeForce + handbrakeForce + resist;
    if (Math.abs(stopping) * dt / mass > speed) {
      const scale = (speed * mass / dt) / Math.abs(stopping);
      brakeForce *= scale;
      handbrakeForce *= scale;
      resist *= scale;
    }

    // --- axle loads: weight shifts back under throttle, forward under braking -------------
    const staticFront = (mass * gravity * rear) / wheelbase;
    const staticRear = (mass * gravity * front) / wheelbase;
    const transfer = THREE.MathUtils.clamp(
      mass * (this.longitudinalAcceleration ?? 0) * (config.centerOfMassHeight ?? 0.45) / wheelbase,
      -staticRear * 0.4,
      staticFront * 0.4
    );
    const frontLoad = staticFront - transfer;
    const rearLoad = staticRear + transfer;

    // --- longitudinal force per axle and what it leaves for cornering (friction circle) ----
    const rearDrive = THREE.MathUtils.clamp(assists.driveBias ?? config.rearDriveShare ?? 0.85, 0, 1);
    const brakeBias = config.brakeBiasFront ?? 0.65;
    const frontDemand = drive * (1 - rearDrive) + brakeForce * brakeBias;
    const rearDemand = drive * rearDrive + brakeForce * (1 - brakeBias);
    const frontCapacity = grip * frontLoad;
    const rearCapacity = grip * rearLoad;
    const frontFx = THREE.MathUtils.clamp(frontDemand, -frontCapacity, frontCapacity);
    const rearFx = THREE.MathUtils.clamp(rearDemand, -rearCapacity, rearCapacity);
    // A spinning or locked tyre keeps only a part of its side grip.
    const spinGrip = config.wheelspinSideGrip ?? 0.5;
    const sideShare = (demand, capacity) =>
      Math.max(spinGrip, Math.sqrt(Math.max(0, 1 - (demand / capacity) ** 2)));
    // Rear tyres already sliding sideways spin up easily: throttle in a slide keeps the rear
    // loose (and holds the drift), lifting off lets it grip again.
    const rearPeakSlip = (2 * grip * staticRear) / (config.corneringStiffnessRear ?? 84000);
    const rearSliding = THREE.MathUtils.smoothstep(Math.abs(this.rearSlip ?? 0) / rearPeakSlip, 1, 2.5);
    const rearDriveUse = rearDemand > 0 ? rearDemand * (1 + (config.driftThrottleGain ?? 0.5) * rearSliding) : rearDemand;
    // The locked rear wheels slide (handbrakeSlide = how much side grip they lose); the
    // handbrake's own braking is part of that, not of the friction circle.
    const slide = THREE.MathUtils.clamp(assists.handbrakeSlide, 0, 0.95) * this.handbrake;
    const frontSide = frontCapacity * sideShare(frontDemand, frontCapacity);
    const rearSide = rearCapacity * sideShare(rearDriveUse, rearCapacity) * (1 - slide);
    let rearHandbrake = THREE.MathUtils.clamp(handbrakeForce, -rearCapacity, rearCapacity);
    if (Math.abs(rearFx + rearHandbrake) > rearCapacity) rearHandbrake = Math.sign(rearHandbrake) * Math.max(0, rearCapacity - Math.abs(rearFx));

    // Gravity along the grade. Standing still without the pedals the car holds (auto hold).
    let slopeForce = -mass * gravityAcceleration * grade / Math.sqrt(1 + grade * grade);
    if (!forwardKey && !backwardKey) slopeForce *= THREE.MathUtils.smoothstep(speed, 0.3, 1.2);
    const longitudinal = onGround
      ? frontFx + rearFx + rearHandbrake + resist + slopeForce
      : -direction * (config.dragCoefficient ?? 0.42) * vx * vx;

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

    // --- lateral: kinematic (slow) ↔ tyre model (fast) ------------------------------------
    const kinematicYaw = THREE.MathUtils.clamp(
      (vx * Math.tan(steer)) / wheelbase,
      -(grip * gravity) / Math.max(speed, 1),
      (grip * gravity) / Math.max(speed, 1)
    );
    const kinematicLateral = THREE.MathUtils.clamp(-vy * mass * (config.lowSpeedGrip ?? 8), -grip * mass * gravity, grip * mass * gravity);

    // Tyre side force: rises with the slip angle to a peak (at peakSlip, where the initial
    // slope equals the cornering stiffness), then eases down to slideGrip of the peak at
    // slideSlip and stays there. A slide past the peak keeps most of the grip, so it can be
    // held with throttle and countersteer, and grip comes back gently on the way out. The
    // rear keeps a little more than the front: with both axles sliding, the car turns back
    // towards where it goes (a slide without throttle ends by itself) instead of spinning.
    const slideGripFront = config.tireSlideGripFront ?? 0.75;
    const slideGripRear = config.tireSlideGripRear ?? 0.85;
    const slideSlip = config.tireSlideSlip ?? 0.5;
    const peakFront = (2 * grip * staticFront) / (config.corneringStiffnessFront ?? 98000);
    const peakRear = rearPeakSlip;
    const tyre = (slip, peak, capacity, slideGrip) => {
      const x = Math.abs(slip) / peak;
      const shape = x < 1
        ? x * (2 - x)
        : 1 - (1 - slideGrip) * THREE.MathUtils.smoothstep(Math.abs(slip), peak, Math.max(slideSlip, peak * 1.5));
      return -Math.sign(slip) * capacity * shape;
    };
    const axleForces = (yaw) => {
      const slipF = Math.atan2(vy + front * yaw, travel) - steer * direction;
      const slipR = Math.atan2(vy - rear * yaw, travel);
      return [tyre(slipF, peakFront, frontSide, slideGripFront), tyre(slipR, peakRear, rearSide, slideGripRear)];
    };
    const [forceFront, forceRear] = axleForces(yawRate);
    const dynamicLateral = forceFront * Math.cos(steer) + forceRear;
    const yawInertia = config.yawInertia ?? mass * front * rear;
    // Integrated in a few sub-steps: the yaw ODE is stiff at high cornering stiffness.
    let dynamicYaw = yawRate;
    const subSteps = 4;
    for (let index = 0; index < subSteps; index++) {
      const [fF, fR] = axleForces(dynamicYaw);
      dynamicYaw += ((front * fF * Math.cos(steer) - rear * fR) / yawInertia) * (dt / subSteps);
    }

    // Stability assist (ESP): a small slip angle is left alone; past it, the rotation beyond
    // what the steering asks for is braked back. The handbrake overrides it.
    if (assists.stability && this.handbrake < 0.5 && Math.abs(dynamicYaw) > Math.abs(kinematicYaw) + 0.05) {
      const strength = THREE.MathUtils.smoothstep(Math.abs(driftAngle), 0.05, 0.16);
      dynamicYaw = THREE.MathUtils.lerp(dynamicYaw, kinematicYaw, 1 - Math.exp(-dt * 8 * strength));
    }
    // Spin guard (scaled with the countersteer assist): past maxDriftAngle, rotation that would
    // open the drift further is damped, so an overcooked slide does not snap into a spin.
    const guardAngle = config.maxDriftAngle ?? 0.6;
    if (countersteer > 0 && Math.abs(driftAngle) > guardAngle && dynamicYaw * driftAngle < 0) {
      const excess = THREE.MathUtils.clamp((Math.abs(driftAngle) - guardAngle) / 0.35, 0, 1);
      dynamicYaw *= 1 - countersteer * excess * (1 - Math.exp(-dt * 10));
    }

    // Reversing and crawling use the kinematic model; the tyre model takes over from a walk.
    // The blend follows the whole ground speed, so a car sliding sideways stays in the tyre
    // model instead of snapping to the kinematic grip.
    const groundSpeedFlat = Math.hypot(vx, vy);
    const blend = vx > 0 ? THREE.MathUtils.smoothstep(groundSpeedFlat, 2.5, 5) : 0;
    // In the air the tyres do nothing: the car keeps its spin and drifts on.
    if (onGround) yawRate = THREE.MathUtils.lerp(kinematicYaw, dynamicYaw, blend);
    const lateral = onGround ? THREE.MathUtils.lerp(kinematicLateral, dynamicLateral, blend) : 0;
    // The steered front tyre's force also points backwards (−F·sinδ): cornering costs speed.
    const corneringDrag = onGround ? -forceFront * Math.sin(steer) * blend : 0;
    this.body.setAngvel({ x: 0, y: yawRate, z: 0 }, true);

    this.body.addForce({
      x: forwardVector.x * (longitudinal + corneringDrag) + leftVector.x * lateral,
      y: lift,
      z: forwardVector.z * (longitudinal + corneringDrag) + leftVector.z * lateral,
    }, true);

    // --- body motion for the visuals (roll in turns, pitch under throttle/brakes) ----------
    const lateralAcceleration = THREE.MathUtils.clamp(vx * yawRate, -12, 12);
    const longitudinalAcceleration = THREE.MathUtils.clamp(longitudinal / mass, -12, 12);
    // Weight transfer for the next step lags the acceleration a little (the body pitches).
    this.longitudinalAcceleration = THREE.MathUtils.lerp(
      this.longitudinalAcceleration ?? 0,
      onGround ? (frontFx + rearFx + rearHandbrake + resist) / mass : 0,
      1 - Math.exp(-dt / 0.12)
    );
    const settle = 1 - Math.exp(-dt * 7);
    this.bodyRoll = (this.bodyRoll ?? 0) +
      (-lateralAcceleration * (config.bodyRoll ?? 0.006) * assists.bodyMotion - (this.bodyRoll ?? 0)) * settle;
    this.bodyPitch = (this.bodyPitch ?? 0) +
      (longitudinalAcceleration * (config.bodyPitch ?? 0.005) * assists.bodyMotion - (this.bodyPitch ?? 0)) * settle;
    this.slipAngle = blend > 0 ? driftAngle : 0;
    this.rearSlip = blend > 0 ? Math.atan2(vy - rear * yawRate, travel) : 0;
    this.wheelspin = rearDriveUse > rearCapacity;

    const horizontalSpeed = Math.hypot(velocity.x, velocity.z);
    for (const wheel of this.wheels ?? []) {
      wheel.rotation.x -= Math.sign(vx || 1) * horizontalSpeed * dt * 2.6;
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
    // The physics body stays level; the visible car leans with the surface under its wheels
    // (measured by the suspension in update), eased so single bumps do not jolt it.
    const slopePitch = this.surfacePitch ?? 0;
    const slopeRoll = this.surfaceRoll ?? 0;
    this.slopePitch = THREE.MathUtils.lerp(this.slopePitch ?? slopePitch, slopePitch, 0.25);
    this.slopeRoll = THREE.MathUtils.lerp(this.slopeRoll ?? slopeRoll, slopeRoll, 0.25);
    this.tilt?.rotation.set((this.bodyPitch ?? 0) + this.slopePitch, 0, (this.bodyRoll ?? 0) + this.slopeRoll);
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
