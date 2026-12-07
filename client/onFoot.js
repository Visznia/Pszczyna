import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import { createCrowdMesh } from "./humans.js";
import { tunable } from "./tuning.js";

/**
 * Walking: the player's character after leaving the car, and the camera that follows it.
 *
 * The character is a kinematic capsule moved by Rapier's character controller, so it slides
 * along walls: buildings, fences, railings, cars (moving and parked). Like the car it does not
 * collide with the ground: it stands on the surface height (terrain or a bridge deck within a
 * step of its feet) and falls when it walks off an edge. Water is not walkable.
 */

// Collision groups (see car.js): the walker is a "wall" to cars and itself hits walls and cars.
const GROUP_WALL = 0x0002;
const GROUP_CAR = 0x0004;
const WALKER_GROUPS = (GROUP_WALL << 16) | (GROUP_WALL | GROUP_CAR);
const CAMERA_QUERY_GROUPS = (GROUP_CAR << 16) | GROUP_WALL;
/** game.json "walker": the character on foot (m, m/s, m/s²) and its camera. */
const WALKER = tunable("walker", {
  radius: 0.3,
  halfHeight: 0.55,
  /** Highest step walked up without jumping. */
  step: 0.5,
  walkSpeed: 1.6,
  runSpeed: 5.2,
  jumpSpeed: 5,
  gravity: 18,
  groundResponse: 10,
  airResponse: 2,
  turnRate: 12,
  look: { top: "#2f4f6f", bottom: "#2b2f36", skin: "#e6b894", hair: "#3b2a1d", height: 1, width: 1 },
  camera: {
    distance: 3.4,
    minDistance: 1.6,
    maxDistance: 9,
    zoomStep: 0.4,
    pitch: -0.15,
    minPitch: -1.2,
    maxPitch: 0.9,
    sensitivity: 0.0024,
    headHeight: 1.62,
    shoulderOffset: 0.45,
  },
});

const WALK_KEYS = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "ShiftLeft", "ShiftRight", "Space"]);

export class Walker {
  constructor({ scene, physics, world, isWater = () => false }) {
    this.physics = physics;
    this.world = world;
    this.isWater = isWater;
    this.position = new THREE.Vector3();
    this.velocity = new THREE.Vector3();
    this.verticalSpeed = 0;
    this.grounded = true;
    this.yaw = 0;
    this.phase = 0;
    this.stride = 0;
    this.active = false;
    /** False while another camera (the free one) has the keyboard. */
    this.inputEnabled = true;
    this.keys = new Set();
    /** Yaw of the camera: movement keys are relative to it. */
    this.viewYaw = 0;
    /** Yaw only, for the minimap. */
    this.heading = new THREE.Object3D();
    this.crowd = createCrowdMesh(1);
    this.crowd.mesh.visible = false;
    scene.add(this.crowd.mesh);
    const look = WALKER.look;
    this.look = {
      top: new THREE.Color(look.top),
      bottom: new THREE.Color(look.bottom),
      skin: new THREE.Color(look.skin),
      hair: new THREE.Color(look.hair),
      height: look.height,
      width: look.width,
    };
    this.controller = physics.createCharacterController(0.02);
    this.controller.setSlideEnabled(true);
    this.controller.setMaxSlopeClimbAngle(Math.PI / 2);
    this.body = null;
    this.collider = null;
    this.bindControls();
  }

  bindControls() {
    const isTypingTarget = (target) => target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    addEventListener("keydown", (event) => {
      if (!this.active || isTypingTarget(event.target) || !WALK_KEYS.has(event.code)) return;
      event.preventDefault();
      this.keys.add(event.code);
    });
    addEventListener("keyup", (event) => this.keys.delete(event.code));
    addEventListener("blur", () => this.keys.clear());
  }

  /** Puts the character at (x, z) facing `yaw` and starts walking. */
  enter(x, z, yaw, nearY = null) {
    const ground = this.world.surfaceHeight(x, z, nearY ?? this.world.heightAt(x, z), WALKER.step);
    this.position.set(x, ground, z);
    this.velocity.set(0, 0, 0);
    this.verticalSpeed = 0;
    this.yaw = yaw;
    this.viewYaw = yaw;
    this.active = true;
    this.keys.clear();
    this.body = this.physics.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(x, ground + WALKER.halfHeight + WALKER.radius, z));
    this.collider = this.physics.createCollider(
      RAPIER.ColliderDesc.capsule(WALKER.halfHeight, WALKER.radius).setCollisionGroups(WALKER_GROUPS),
      this.body,
    );
    this.crowd.mesh.visible = true;
    this.draw();
  }

  leave() {
    this.active = false;
    this.keys.clear();
    if (this.body) this.physics.removeRigidBody(this.body);
    this.body = null;
    this.collider = null;
    this.crowd.mesh.visible = false;
  }

  /** One physics step (fixed dt). */
  update(dt) {
    if (!this.active) return;
    // With the free camera the walker stands still (the flying keys must not move it).
    if (!this.inputEnabled) this.keys.clear();
    const keys = this.keys;
    const axis = (plus, minus) => (plus.some((code) => keys.has(code)) ? 1 : 0) - (minus.some((code) => keys.has(code)) ? 1 : 0);
    const ahead = axis(["KeyW", "ArrowUp"], ["KeyS", "ArrowDown"]);
    const right = axis(["KeyD", "ArrowRight"], ["KeyA", "ArrowLeft"]);
    const running = keys.has("ShiftLeft") || keys.has("ShiftRight");
    const sin = Math.sin(this.viewYaw);
    const cos = Math.cos(this.viewYaw);
    // Forward is -Z turned by the view's yaw.
    let wishX = -sin * ahead + cos * right;
    let wishZ = -cos * ahead - sin * right;
    const length = Math.hypot(wishX, wishZ);
    if (length > 1) {
      wishX /= length;
      wishZ /= length;
    }
    const STEP = WALKER.step;
    const speed = running ? WALKER.runSpeed : WALKER.walkSpeed;
    const response = this.grounded ? WALKER.groundResponse : WALKER.airResponse;
    const blend = 1 - Math.exp(-dt * response);
    this.velocity.x += (wishX * speed - this.velocity.x) * blend;
    this.velocity.z += (wishZ * speed - this.velocity.z) * blend;
    if (length > 0.1) {
      // Turn the body smoothly towards where it walks.
      const wanted = Math.atan2(-wishX, -wishZ);
      let turn = wanted - this.yaw;
      turn = Math.atan2(Math.sin(turn), Math.cos(turn));
      this.yaw += turn * (1 - Math.exp(-dt * WALKER.turnRate));
    }

    if (keys.has("Space") && this.grounded) {
      this.verticalSpeed = WALKER.jumpSpeed;
      this.grounded = false;
    }

    // Horizontal move against walls.
    const desired = { x: this.velocity.x * dt, y: 0, z: this.velocity.z * dt };
    this.controller.computeColliderMovement(this.collider, desired, undefined, WALKER_GROUPS);
    const moved = this.controller.computedMovement();
    let nextX = this.position.x + moved.x;
    let nextZ = this.position.z + moved.z;
    // Water and steps higher than a stair stop the walker like a wall.
    const groundHere = this.world.surfaceHeight(this.position.x, this.position.z, this.position.y + 0.1, STEP);
    const groundNext = this.world.surfaceHeight(nextX, nextZ, this.position.y + 0.1, STEP);
    const onDeck = groundNext > this.world.heightAt(nextX, nextZ) + 0.5;
    if ((!onDeck && this.isWater(nextX, nextZ)) || (this.grounded && groundNext - groundHere > STEP)) {
      nextX = this.position.x;
      nextZ = this.position.z;
      this.velocity.x *= 0.2;
      this.velocity.z *= 0.2;
    }

    // Vertical: stand on the surface, fall off edges, land after a jump.
    const ground = this.world.surfaceHeight(nextX, nextZ, this.position.y + 0.1, STEP);
    let nextY = this.position.y;
    if (this.grounded && this.position.y - ground < 0.6) {
      // Walking down a slope or a kerb sticks to the ground.
      nextY = ground;
      this.verticalSpeed = 0;
    } else {
      this.verticalSpeed -= WALKER.gravity * dt;
      nextY += this.verticalSpeed * dt;
      if (nextY <= ground) {
        nextY = ground;
        this.verticalSpeed = 0;
        this.grounded = true;
      } else {
        this.grounded = false;
      }
    }
    if (this.verticalSpeed > 0) this.grounded = false;

    const travelled = Math.hypot(nextX - this.position.x, nextZ - this.position.z);
    this.position.set(nextX, nextY, nextZ);
    this.body.setNextKinematicTranslation({ x: nextX, y: nextY + WALKER.halfHeight + WALKER.radius, z: nextZ });
    const horizontal = travelled / dt;
    this.phase += (travelled / (running ? 2.2 : 1.5)) * Math.PI * 2;
    const strideTarget = this.grounded ? Math.min(1.6, horizontal / (horizontal > 3 ? 3.2 : 1.35)) : 0.3;
    this.stride += (strideTarget - this.stride) * (1 - Math.exp(-dt * 10));
  }

  /** Writes the character's pose into its mesh (every frame). */
  draw() {
    this.crowd.set(0, this.position.x, this.position.y + 0.17, this.position.z, this.yaw, this.phase, this.stride, this.look);
    this.crowd.commit(1);
    this.heading.rotation.set(0, this.viewYaw, 0);
    this.heading.updateMatrix();
  }

  get speed() {
    return Math.hypot(this.velocity.x, this.velocity.z);
  }

  getTelemetry() {
    return { speedKmh: this.speed * 3.6, gear: this.speed > 3 ? "BIEG" : this.speed > 0.3 ? "MARSZ" : "STOI" };
  }
}

/**
 * Third-person camera over the walker's shoulder. The mouse orbits it (click the view to
 * lock the pointer, or drag); the wheel sets the distance. It is pulled in front of walls
 * between the head and the camera.
 */
export class WalkCamera {
  constructor(domElement, camera, physics) {
    this.domElement = domElement;
    this.camera = camera;
    this.physics = physics;
    this.enabled = false;
    this.yaw = 0;
    this.pitch = WALKER.camera.pitch;
    this.distance = WALKER.camera.distance;
    this.sensitivity = WALKER.camera.sensitivity;
    this.groundHeight = null;
    this.current = this.distance;
    this.bindControls();
  }

  bindControls() {
    let dragging = false;
    this.domElement.addEventListener("mousedown", (event) => {
      if (!this.enabled) return;
      dragging = true;
      if (event.button === 0 && document.pointerLockElement !== this.domElement) {
        this.domElement.requestPointerLock?.()?.catch?.(() => {});
      }
    });
    addEventListener("mouseup", () => { dragging = false; });
    addEventListener("mousemove", (event) => {
      if (!this.enabled || (!dragging && document.pointerLockElement !== this.domElement)) return;
      this.yaw -= event.movementX * this.sensitivity;
      this.pitch = THREE.MathUtils.clamp(this.pitch - event.movementY * this.sensitivity, WALKER.camera.minPitch, WALKER.camera.maxPitch);
    });
    this.domElement.addEventListener("wheel", (event) => {
      if (!this.enabled) return;
      const { zoomStep, minDistance, maxDistance } = WALKER.camera;
      this.distance = THREE.MathUtils.clamp(this.distance + Math.sign(event.deltaY) * zoomStep, minDistance, maxDistance);
    }, { passive: true });
  }

  enable(yaw) {
    this.yaw = yaw;
    this.pitch = WALKER.camera.pitch;
    this.current = this.distance;
    this.enabled = true;
  }

  disable() {
    this.enabled = false;
    if (document.pointerLockElement === this.domElement) document.exitPointerLock?.();
  }

  update(dt, walker) {
    const head = new THREE.Vector3(walker.position.x, walker.position.y + WALKER.camera.headHeight, walker.position.z);
    const cosPitch = Math.cos(this.pitch);
    // Backwards from the view direction, a little to the right of the head.
    const back = new THREE.Vector3(Math.sin(this.yaw) * cosPitch, -Math.sin(this.pitch), Math.cos(this.yaw) * cosPitch);
    const shoulder = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw)).multiplyScalar(WALKER.camera.shoulderOffset);
    const origin = head.clone().add(shoulder);
    let reach = this.distance;
    const hit = this.physics.castRay(new RAPIER.Ray(origin, back), this.distance + 0.3, true, undefined, CAMERA_QUERY_GROUPS, walker.collider ?? undefined, walker.body ?? undefined);
    if (hit) reach = Math.max(0.4, (hit.timeOfImpact ?? hit.toi) - 0.3);
    // Pull in at once, ease back out.
    this.current = reach < this.current ? reach : this.current + (reach - this.current) * (1 - Math.exp(-dt * 4));
    const position = origin.addScaledVector(back, this.current);
    const floor = this.groundHeight?.(position.x, position.z);
    if (Number.isFinite(floor) && position.y < floor + 0.4) position.y = floor + 0.4;
    this.camera.position.copy(position);
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, "YXZ"));
    walker.viewYaw = this.yaw;
  }
}
