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

const vehicleModelUrl = new URL("../models/vehicles/yellow-cab.glb", import.meta.url).href;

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
     * the handbrake takes away; `stability` turns on the ESP-style assist.
     */
    this.assists = {
      power: 1,
      grip: 1,
      brakes: 1,
      steering: 1,
      steeringReturn: 1,
      handbrakeSlide: 1 - (config.handbrakeRearGrip ?? 0.3),
      stability: false,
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
      if (event.code === "KeyR" && !event.repeat) this.reset();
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
   * Lateral: a bicycle model with tyre slip angles. Each axle produces a cornering force
   * (−Cα·α, capped by μ·load on that axle); together they accelerate the car sideways and
   * turn it through the yaw moment and inertia, so the car settles into a turn, can under-
   * or oversteer, and slides with the handbrake (rear grip drops). Below a few m/s slip angles
   * are ill-defined, so the model blends into kinematic steering (v·tanδ / wheelbase).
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
    // Traction control (part of the stability assist): less power while the car slides.
    if (assists.stability && drive > 0 && Math.abs(Math.atan2(vy, Math.max(vx, 0.5))) > 0.12) drive *= 0.5;
    const direction = Math.sign(vx);
    const rolling = Math.min(1, speed / 0.5);
    let resist = -direction * (
      (config.dragCoefficient ?? 0.42) * vx * vx +
      (config.rollingResistance ?? 0.013) * mass * gravity * rolling +
      (this.throttle < 0.05 ? (config.engineBraking ?? 450) * rolling : 0)
    );
    let brakeForce = -direction * this.brake * (config.brakeForce ?? 9500) * assists.brakes;
    if (handbrake) brakeForce -= direction * (config.handbrakeForce ?? 4500) * rolling;
    // Brakes and resistance only slow the car down, they never push it backwards.
    const stopping = brakeForce + resist;
    if (Math.abs(stopping) * dt / mass > speed) {
      const scale = (speed * mass / dt) / Math.abs(stopping);
      brakeForce *= scale;
      resist *= scale;
    }
    const tractionLimit = grip * mass * gravity;
    // Gravity along the grade. Standing still without the pedals the car holds (auto hold).
    let slopeForce = -mass * gravityAcceleration * grade / Math.sqrt(1 + grade * grade);
    if (!forwardKey && !backwardKey) slopeForce *= THREE.MathUtils.smoothstep(speed, 0.3, 1.2);
    const longitudinal = onGround
      ? THREE.MathUtils.clamp(drive + brakeForce, -tractionLimit, tractionLimit) + resist + slopeForce
      : -direction * (config.dragCoefficient ?? 0.42) * vx * vx;

    // --- steering ------------------------------------------------------------------------
    const steeringInput = (left ? 1 : 0) - (right ? 1 : 0);
    const maxSteeringAngle = (config.maxSteeringAngle ?? 0.58) /
      (1 + (speed * speed) / (config.steeringSpeedFalloff ?? 300));
    const targetSteeringAngle = steeringInput * maxSteeringAngle;
    // Self-centring is quicker than turning in, as with a real steering rack.
    const steeringRate = steeringInput === 0 || Math.sign(targetSteeringAngle - this.steeringAngle) !== Math.sign(this.steeringAngle)
      ? (config.steeringReturnRate ?? 4.5) * assists.steeringReturn
      : (config.steeringRate ?? 2.6) * assists.steering;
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
    const kinematicLateral = THREE.MathUtils.clamp(-vy * mass * (config.lowSpeedGrip ?? 8), -tractionLimit, tractionLimit);

    const frontLoad = (mass * gravity * rear) / wheelbase;
    const rearLoad = (mass * gravity * front) / wheelbase;
    const slide = THREE.MathUtils.clamp(assists.handbrakeSlide, 0, 0.95);
    const rearGripScale = handbrake ? 1 - slide : 1;
    const frontStiffness = config.corneringStiffnessFront ?? 70000;
    const rearStiffness = (config.corneringStiffnessRear ?? 80000) * (handbrake ? 1 - slide * 0.7 : 1);
    const travel = Math.max(speed, 0.5);
    const slipFront = Math.atan2(vy + front * yawRate, travel) - steer * direction;
    const slipRear = Math.atan2(vy - rear * yawRate, travel);
    const forceFront = THREE.MathUtils.clamp(-frontStiffness * slipFront, -grip * frontLoad, grip * frontLoad);
    const forceRear = THREE.MathUtils.clamp(
      -rearStiffness * slipRear,
      -grip * rearLoad * rearGripScale,
      grip * rearLoad * rearGripScale
    );
    const dynamicLateral = forceFront * Math.cos(steer) + forceRear;
    const yawInertia = config.yawInertia ?? mass * front * rear;
    // Integrated in a few sub-steps: the yaw ODE is stiff at high cornering stiffness.
    let dynamicYaw = yawRate;
    const subSteps = 4;
    for (let index = 0; index < subSteps; index++) {
      const slipF = Math.atan2(vy + front * dynamicYaw, travel) - steer * direction;
      const slipR = Math.atan2(vy - rear * dynamicYaw, travel);
      const fF = THREE.MathUtils.clamp(-frontStiffness * slipF, -grip * frontLoad, grip * frontLoad);
      const fR = THREE.MathUtils.clamp(-rearStiffness * slipR, -grip * rearLoad * rearGripScale, grip * rearLoad * rearGripScale);
      dynamicYaw += ((front * fF * Math.cos(steer) - rear * fR) / yawInertia) * (dt / subSteps);
    }

    // Stability assist: when the car rotates faster than the steering asks for (oversteer),
    // brake that rotation back towards the kinematic yaw rate. The handbrake overrides it.
    if (assists.stability && !handbrake && Math.abs(dynamicYaw) > Math.abs(kinematicYaw) + 0.05) {
      dynamicYaw = THREE.MathUtils.lerp(dynamicYaw, kinematicYaw, 1 - Math.exp(-dt * 8));
    }

    // Reversing and crawling use the kinematic model; the tyre model takes over from ~3–6 m/s.
    const blend = vx > 0 ? THREE.MathUtils.smoothstep(vx, 3, 6) : 0;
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
    const settle = 1 - Math.exp(-dt * 7);
    this.bodyRoll = (this.bodyRoll ?? 0) +
      (-lateralAcceleration * (config.bodyRoll ?? 0.006) * assists.bodyMotion - (this.bodyRoll ?? 0)) * settle;
    this.bodyPitch = (this.bodyPitch ?? 0) +
      (longitudinalAcceleration * (config.bodyPitch ?? 0.005) * assists.bodyMotion - (this.bodyPitch ?? 0)) * settle;
    this.slipAngle = blend > 0 ? Math.atan2(vy, travel) : 0;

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
    return { speedKmh, gear };
  }
}
