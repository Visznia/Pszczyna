import * as THREE from "three";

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
    this.position = this.camera.position;
    /** "chase" (behind the car), "far" (wider chase view) or "hood" (driver's view over the bonnet). */
    this.mode = "chase";
    /** 0 = rigidly attached, 1 = lazy, lagging camera. */
    this.smoothing = 0.3;
    /** Called with the new distance when the mouse wheel zooms. */
    this.onZoom = null;
    this.bindControls(domElement);
  }

  bindControls(domElement) {
    domElement.addEventListener("wheel", (event) => {
      if (this.paused) return;
      this.distance = THREE.MathUtils.clamp(this.distance + Math.sign(event.deltaY) * 0.5, 5, 18);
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
      desired.copy(target.position).addScaledVector(forward, 0.35);
      desired.y += 1.45;
      lookAt.copy(target.position).addScaledVector(forward, 25);
      lookAt.y += 1.1;
    } else {
      const far = this.mode === "far";
      const distance = this.distance * (far ? 1.7 : 1);
      const height = this.height * (far ? 1.5 : 1);
      desired.copy(target.position).addScaledVector(forward, -distance);
      desired.y += height;
      lookAt.copy(target.position);
      lookAt.y += 1;
    }

    // From the bonnet the camera is part of the car; any lag would show its insides.
    const alpha = hood ? 1 : 1 - Math.exp(-dt * this.followRate());
    this.position.lerp(desired, alpha);
    // Behind the car on a slope the chase camera must not sink into the hill.
    const floor = this.groundHeight?.(this.position.x, this.position.z);
    if (floor !== undefined && this.position.y < floor + 0.8) this.position.y = floor + 0.8;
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
    this.speed = 14;
    this.yaw = 0;
    this.pitch = 0;
    this.sensitivity = 0.0022;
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
      this.speed = THREE.MathUtils.clamp(this.speed * (event.deltaY > 0 ? 1 / 1.25 : 1.25), 2, 200);
    }, { passive: true });
  }

  look(dx, dy) {
    this.yaw -= dx * this.sensitivity;
    this.pitch = THREE.MathUtils.clamp(this.pitch - dy * this.sensitivity, -1.55, 1.55);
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
    const fast = keys.has("ShiftLeft") || keys.has("ShiftRight") ? 4 : 1;
    move.multiplyScalar(this.speed * fast);
    // Eases in and out instead of starting and stopping dead.
    this.velocity.lerp(move, 1 - Math.exp(-dt * 8));
    const position = this.camera.position;
    position.addScaledVector(this.velocity, dt);
    const floor = this.groundHeight?.(position.x, position.z);
    if (Number.isFinite(floor) && position.y < floor + 0.5) position.y = floor + 0.5;
    euler.set(this.pitch, this.yaw, 0, "YXZ");
    this.camera.quaternion.setFromEuler(euler);
    this.heading.rotation.set(0, this.yaw, 0);
    this.heading.updateMatrix();
  }
}
