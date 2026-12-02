import * as THREE from "three";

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
    this.cockpit = false;
    this.bindControls(domElement);
  }

  bindControls(domElement) {
    domElement.addEventListener("wheel", (event) => {
      this.distance = THREE.MathUtils.clamp(this.distance + Math.sign(event.deltaY) * 0.8, 5, 18);
    });
  }

  update(dt) {
    const yaw = this.target.quaternion.clone();
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(yaw).normalize();
    const desired = this.cockpit
      ? this.target.position.clone().add(forward.clone().multiplyScalar(1.2)).add(new THREE.Vector3(0, 1.2, 0))
      : this.target.position.clone()
          .add(forward.clone().multiplyScalar(-this.distance))
          .add(new THREE.Vector3(0, this.height, 0));

    const alpha = 1 - Math.exp(-dt * 7);
    this.position.lerp(desired, alpha);

    const lookAt = this.cockpit
      ? this.target.position.clone().add(forward.clone().multiplyScalar(25)).add(new THREE.Vector3(0, 0.8, 0))
      : this.target.position.clone().add(new THREE.Vector3(0, 1, 0));
    const previousLook = this.camera.userData.lookAt ?? lookAt.clone();
    const smoothLook = previousLook.lerp(lookAt, alpha);
    this.camera.userData.lookAt = smoothLook;
    this.camera.lookAt(smoothLook);
  }
}
