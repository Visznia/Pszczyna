import * as THREE from "three";

export const CAMERA_MODES = ["chase", "far", "hood"];

const forward = new THREE.Vector3();
const desired = new THREE.Vector3();
const lookAt = new THREE.Vector3();

export class FollowCamera {
  constructor(domElement, target, config = {}) {
    this.camera = new THREE.PerspectiveCamera(
      config.fieldOfView ?? 60,
      innerWidth / innerHeight,
      config.near ?? 0.1,
      config.far ?? 2500
    );
    this.target = target;
    this.distance = config.distance ?? 9;
    this.height = config.height ?? 4.2;
    this.position = this.camera.position;
    /** "chase" (behind the car), "far" (wider chase view) or "hood" (driver's view over the bonnet). */
    this.mode = "chase";
    /** 0 = rigidly attached, 1 = lazy, lagging camera. */
    this.smoothing = 0.5;
    /** Called with the new distance when the mouse wheel zooms. */
    this.onZoom = null;
    this.bindControls(domElement);
  }

  bindControls(domElement) {
    domElement.addEventListener("wheel", (event) => {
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
