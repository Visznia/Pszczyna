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

export class Car {
  constructor(scene, physics, spawn, config = {}) {
    this.scene = scene;
    this.physics = physics;
    this.config = config;
    this.keys = new Set();
    this.steeringAngle = 0;
    this.resetPosition = new THREE.Vector3(spawn.x, 1, spawn.z);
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
    gltf.scene.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
      }
    });
    this.object.add(this.vehicleModel);
    this.steeringNodes = ["steer-fl", "steer-fr"]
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
      .setLinearDamping(this.config.linearDamping ?? 1.25)
      .setAngularDamping(this.config.angularDamping ?? 3.5)
      .setRotation({ x: 0, y: Math.sin(this.resetHeading / 2), z: 0, w: Math.cos(this.resetHeading / 2) })
      .setGravityScale(this.config.gravityScale ?? 1.8)
      .setCcdEnabled(true)
      .setCanSleep(false);
    this.body = this.physics.createRigidBody(desc);
    this.body.setEnabledRotations(false, true, false, true);
    const colliderDesc = RAPIER.ColliderDesc.cuboid(
      collider.halfWidth ?? 0.95,
      collider.halfHeight ?? 0.55,
      collider.halfLength ?? 2.1
    )
      .setMass(this.config.mass ?? 1250)
      .setRestitution(this.config.linearRestitution ?? 0.05)
      .setFriction(this.config.friction ?? 0.9);
    this.physics.createCollider(colliderDesc, this.body);
  }

  bindControls() {
    // Typing in the settings panel or the OSM editor must not drive the car
    // (and Space must still insert a space there).
    const isTypingTarget = (target) => target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    addEventListener("keydown", (event) => {
      if (isTypingTarget(event.target)) return;
      if (["KeyW", "KeyA", "KeyS", "KeyD", "KeyR", "Space"].includes(event.code)) {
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
    this.body.setTranslation({ x: this.resetPosition.x, y: 1, z: this.resetPosition.z }, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setRotation(
      { x: 0, y: Math.sin(this.resetHeading / 2), z: 0, w: Math.cos(this.resetHeading / 2) },
      true
    );
    this.keys.clear();
  }

  setSpawn(spawn) {
    if (![spawn.x, spawn.z, spawn.heading].every(Number.isFinite)) {
      throw new Error("Nieprawidłowy punkt startowy pojazdu");
    }
    this.resetPosition.set(spawn.x, 1, spawn.z);
    this.resetHeading = spawn.heading;
    this.reset();
  }

  update(dt) {
    // Rapier retains accumulated forces between steps; apply only this frame's forces.
    this.body.resetForces(true);

    const forward = this.keys.has("KeyW");
    const backward = this.keys.has("KeyS");
    const left = this.keys.has("KeyA");
    const right = this.keys.has("KeyD");
    const handbrake = this.keys.has("Space");

    const velocity = this.body.linvel();
    const horizontalSpeed = Math.hypot(velocity.x, velocity.z);
    const quaternion = this.body.rotation();
    const rotation = new THREE.Quaternion(quaternion.x, quaternion.y, quaternion.z, quaternion.w);
    const forwardVector = new THREE.Vector3(0, 0, -1).applyQuaternion(rotation);
    forwardVector.y = 0;
    forwardVector.normalize();

    const rightVector = new THREE.Vector3(1, 0, 0).applyQuaternion(rotation).normalize();
    const longitudinalSpeed = velocity.x * forwardVector.x + velocity.z * forwardVector.z;
    const lateralSpeed = velocity.x * rightVector.x + velocity.z * rightVector.z;

    const wantsBrake = (backward && longitudinalSpeed > 0.25) ||
      (forward && longitudinalSpeed < -0.25);
    const wantsDriveForward = forward && longitudinalSpeed >= -0.25;
    const wantsReverse = backward && longitudinalSpeed <= 0.25;

    if (wantsBrake) {
      const direction = Math.sign(longitudinalSpeed);
      const brakeForce = this.config.brakeForce ?? 4300;
      this.body.addForce({
        x: -forwardVector.x * direction * brakeForce,
        y: 0,
        z: -forwardVector.z * direction * brakeForce,
      }, true);
    } else if (wantsDriveForward && longitudinalSpeed < (this.config.forwardSpeedLimit ?? 22)) {
      const force = this.config.forwardForce ?? 3500;
      this.body.addForce({
        x: forwardVector.x * force,
        y: 0,
        z: forwardVector.z * force,
      }, true);
    } else if (wantsReverse && longitudinalSpeed > -(this.config.reverseSpeedLimit ?? 5.5)) {
      const force = this.config.reverseForce ?? 1800;
      this.body.addForce({
        x: -forwardVector.x * force,
        y: 0,
        z: -forwardVector.z * force,
      }, true);
    }

    const steeringInput = (left ? 1 : 0) - (right ? 1 : 0);
    const speed = Math.abs(longitudinalSpeed);
    const maxSteeringAngle = (this.config.maxSteeringAngle ?? 0.58) /
      (1 + (speed * speed) / (this.config.steeringSpeedFalloff ?? 300));
    const targetSteeringAngle = steeringInput * maxSteeringAngle;
    const maxSteeringChange = (this.config.steeringRate ?? 2.6) * dt;
    this.steeringAngle += THREE.MathUtils.clamp(
      targetSteeringAngle - this.steeringAngle,
      -maxSteeringChange,
      maxSteeringChange
    );

    const wheelbase = this.config.wheelbase ?? 2.7;
    const yawRateLimit = Math.min(
      this.config.maxYawRate ?? 1.2,
      (this.config.maxLateralAcceleration ?? 6) / Math.max(speed, 1)
    );
    const yawRate = THREE.MathUtils.clamp(
      (longitudinalSpeed * Math.tan(this.steeringAngle)) / wheelbase,
      -yawRateLimit,
      yawRateLimit
    );
    this.body.setAngvel({ x: 0, y: yawRate, z: 0 }, true);

    const lateralGripResponse = handbrake
      ? (this.config.lateralGripResponse ?? 2.5) * 0.25
      : (this.config.lateralGripResponse ?? 2.5);
    const maxLateralForce = (this.config.tireFriction ?? 0.9) *
      (this.config.mass ?? 1250) * 9.81;
    const lateralForce = THREE.MathUtils.clamp(
      -lateralSpeed * (this.config.mass ?? 1250) * lateralGripResponse,
      -maxLateralForce,
      maxLateralForce
    );
    this.body.addForce({
      x: rightVector.x * lateralForce,
      y: 0,
      z: rightVector.z * lateralForce,
    }, true);

    this.body.setLinearDamping(handbrake
      ? (this.config.handbrakeDamping ?? 0.4)
      : (!forward && !backward ? (this.config.coastingDamping ?? 0.08) : (this.config.linearDamping ?? 0.08)));

    for (const wheel of this.wheels) {
      wheel.rotation.x -= horizontalSpeed * dt * 2.6;
    }
    for (const steeringNode of this.steeringNodes) {
      steeringNode.rotation.y = -this.steeringAngle;
    }
  }

  sync() {
    const position = this.body.translation();
    const rotation = this.body.rotation();
    this.object.position.set(position.x, position.y - 0.55, position.z);
    this.object.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
    this.position.set(position.x, position.y, position.z);

    if (position.y < -20) this.reset();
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
