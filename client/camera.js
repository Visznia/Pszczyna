import * as THREE from "three";
import { tunable } from "./tuning.js";

export const CAMERA_MODES = ["chase", "far", "hood"];

const forward = new THREE.Vector3();
const desired = new THREE.Vector3();
const lookAt = new THREE.Vector3();

export class FollowCamera {
  constructor(domElement, target, config = {}) {
    this.camera = new THREE.PerspectiveCamera(
      config.fieldOfView ?? 50,
      innerWidth / innerHeight,
      config.near ?? 0.1,
      config.far ?? 2500
    );
    this.target = target;
    this.distance = config.distance ?? 6;
    this.height = config.height ?? 2;
    this.minDistance = config.minDistance ?? 5;
    this.maxDistance = config.maxDistance ?? 18;
    this.zoomStep = config.zoomStep ?? 0.5;
    /** Wider "far" chase view: distance and height multipliers. */
    this.farScale = config.farScale ?? { distance: 1.7, height: 1.5 };
    /** Driver's view: eye forward of / above the car origin, and the look-at point ahead. */
    this.hood = config.hood ?? { forward: 0.35, height: 1.45, lookAhead: 25, lookHeight: 1.1 };
    this.lookHeight = config.lookHeight ?? 1;
    /** The chase camera keeps at least this much above the ground. */
    this.groundClearance = config.groundClearance ?? 0.8;
    this.position = this.camera.position;
    /** "chase" (behind the car), "far" (wider chase view) or "hood" (driver's view over the bonnet). */
    this.mode = "chase";
    /** 0 = rigidly attached, 1 = lazy, lagging camera. */
    this.smoothing = config.smoothing ?? 0.3;
    /** Called with the new distance when the mouse wheel zooms. */
    this.onZoom = null;
    this.bindControls(domElement);
  }

  bindControls(domElement) {
    domElement.addEventListener("wheel", (event) => {
      if (this.paused) return;
      this.distance = THREE.MathUtils.clamp(this.distance + Math.sign(event.deltaY) * this.zoomStep, this.minDistance, this.maxDistance);
      this.onZoom?.(this.distance);
    }, { passive: true });
  }

  /** Follow speed (1/s) for the current smoothing; 0.5 keeps the original feel (7/s). */
  followRate() {
    const s = THREE.MathUtils.clamp(this.smoothing, 0, 1);
    return s <= 0.5 ? THREE.MathUtils.lerp(30, 7, s * 2) : THREE.MathUtils.lerp(7, 2, (s - 0.5) * 2);
  }

  update(dt) {
    const target = this.target;
    forward.set(0, 0, -1).applyQuaternion(target.quaternion).normalize();
    const hood = this.mode === "hood";
    if (hood) {
      desired.copy(target.position).addScaledVector(forward, this.hood.forward);
      desired.y += this.hood.height;
      lookAt.copy(target.position).addScaledVector(forward, this.hood.lookAhead);
      lookAt.y += this.hood.lookHeight;
    } else {
      const far = this.mode === "far";
      const distance = this.distance * (far ? this.farScale.distance : 1);
      const height = this.height * (far ? this.farScale.height : 1);
      desired.copy(target.position).addScaledVector(forward, -distance);
      desired.y += height;
      lookAt.copy(target.position);
      lookAt.y += this.lookHeight;
    }

    // From the bonnet the camera is part of the car; any lag would show its insides.
    const alpha = hood ? 1 : 1 - Math.exp(-dt * this.followRate());
    this.position.lerp(desired, alpha);
    // Behind the car on a slope the chase camera must not sink into the hill.
    const floor = this.groundHeight?.(this.position.x, this.position.z);
    if (floor !== undefined && this.position.y < floor + this.groundClearance) this.position.y = floor + this.groundClearance;
    const smoothLook = this.camera.userData.lookAt ?? lookAt.clone();
    smoothLook.lerp(lookAt, hood ? 1 : alpha);
    this.camera.userData.lookAt = smoothLook;
    this.camera.lookAt(smoothLook);
  }
}

const FREE_KEYS = new Set([
  "KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE", "KeyC", "Space", "ShiftLeft", "ShiftRight",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
]);
/** game.json "freeCamera": the spectator camera (F). */
const FREE = tunable("freeCamera", {
  speed: 14,
  minSpeed: 2,
  maxSpeed: 200,
  /** Speed factor per wheel notch. */
  wheelFactor: 1.25,
  /** Speed multiplier with Shift. */
  fastFactor: 4,
  sensitivity: 0.0022,
  maxPitch: 1.55,
  /** Ease in/out of the movement (1/s). */
  response: 8,
  groundClearance: 0.5,
});

const move = new THREE.Vector3();
const euler = new THREE.Euler(0, 0, 0, "YXZ");

/**
 * Free-flying camera (spectator). Drives the same PerspectiveCamera as the follow camera, so
 * the post-processing chain keeps working and switching back glides into the chase view.
 *
 * WASD / arrows move along the view, Space or E up, Q or C down (not Ctrl: Ctrl+W closes the
 * browser tab), Shift is
 * four times faster and the mouse wheel sets the base speed. The mouse looks around while
 * the pointer is locked (click the view) or while a button is held and dragged.
 */
export class FreeCamera {
  constructor(domElement, camera) {
    this.domElement = domElement;
    this.camera = camera;
    this.enabled = false;
    /** Base flying speed (m/s). */
    this.speed = FREE.speed;
    this.yaw = 0;
    this.pitch = 0;
    this.sensitivity = FREE.sensitivity;
    this.keys = new Set();
    /** Ground height at (x, z): the camera never goes below it. */
    this.groundHeight = null;
    /** Yaw only (for the minimap heading). */
    this.heading = new THREE.Object3D();
    this.velocity = new THREE.Vector3();
    this.bindControls();
  }

  bindControls() {
    const isTypingTarget = (target) => target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    addEventListener("keydown", (event) => {
      if (!this.enabled || isTypingTarget(event.target) || !FREE_KEYS.has(event.code)) return;
      event.preventDefault();
      this.keys.add(event.code);
    });
    addEventListener("keyup", (event) => this.keys.delete(event.code));
    addEventListener("blur", () => this.keys.clear());

    let dragging = false;
    this.domElement.addEventListener("mousedown", (event) => {
      if (!this.enabled) return;
      dragging = true;
      // A plain click locks the pointer: mouse look without holding a button.
      if (event.button === 0 && document.pointerLockElement !== this.domElement) {
        this.domElement.requestPointerLock?.()?.catch?.(() => {});
      }
    });
    addEventListener("mouseup", () => { dragging = false; });
    addEventListener("mousemove", (event) => {
      if (!this.enabled || (!dragging && document.pointerLockElement !== this.domElement)) return;
      this.look(event.movementX, event.movementY);
    });
    this.domElement.addEventListener("wheel", (event) => {
      if (!this.enabled) return;
      this.speed = THREE.MathUtils.clamp(this.speed * (event.deltaY > 0 ? 1 / FREE.wheelFactor : FREE.wheelFactor), FREE.minSpeed, FREE.maxSpeed);
    }, { passive: true });
  }

  look(dx, dy) {
    this.yaw -= dx * this.sensitivity;
    this.pitch = THREE.MathUtils.clamp(this.pitch - dy * this.sensitivity, -FREE.maxPitch, FREE.maxPitch);
  }

  /** Starts flying from where the camera is now, looking the same way. */
  enable() {
    euler.setFromQuaternion(this.camera.quaternion, "YXZ");
    this.yaw = euler.y;
    this.pitch = euler.x;
    this.velocity.set(0, 0, 0);
    this.keys.clear();
    this.enabled = true;
  }

  disable() {
    this.enabled = false;
    this.keys.clear();
    if (document.pointerLockElement === this.domElement) document.exitPointerLock?.();
  }

  update(dt) {
    const keys = this.keys;
    const axis = (plus, minus) => (plus.some((code) => keys.has(code)) ? 1 : 0) - (minus.some((code) => keys.has(code)) ? 1 : 0);
    const ahead = axis(["KeyW", "ArrowUp"], ["KeyS", "ArrowDown"]);
    const right = axis(["KeyD", "ArrowRight"], ["KeyA", "ArrowLeft"]);
    const up = axis(["Space", "KeyE"], ["KeyQ", "KeyC"]);
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    // Forward is -Z rotated by the yaw; moving ahead follows the view's pitch too.
    const pitchCos = Math.cos(this.pitch);
    move.set(
      -sin * pitchCos * ahead + cos * right,
      Math.sin(this.pitch) * ahead + up,
      -cos * pitchCos * ahead - sin * right
    );
    if (move.lengthSq() > 1) move.normalize();
    const fast = keys.has("ShiftLeft") || keys.has("ShiftRight") ? FREE.fastFactor : 1;
    move.multiplyScalar(this.speed * fast);
    // Eases in and out instead of starting and stopping dead.
    this.velocity.lerp(move, 1 - Math.exp(-dt * FREE.response));
    const position = this.camera.position;
    position.addScaledVector(this.velocity, dt);
    const floor = this.groundHeight?.(position.x, position.z);
    if (Number.isFinite(floor) && position.y < floor + FREE.groundClearance) position.y = floor + FREE.groundClearance;
    euler.set(this.pitch, this.yaw, 0, "YXZ");
    this.camera.quaternion.setFromEuler(euler);
    this.heading.rotation.set(0, this.yaw, 0);
    this.heading.updateMatrix();
  }
}
