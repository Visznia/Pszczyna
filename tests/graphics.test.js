import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { GameWorld, impostorBounds } from "../client/world.js";
import { sunDirection } from "../client/environment.js";
import { applyMaterialShader } from "../client/materialShaders.js";
import { createSceneDeserializer, serializeScene } from "../client/sceneTransfer.js";

test("the sun rises in the east, culminates in the south and sets in the west", () => {
  const morning = sunDirection(7);
  const noon = sunDirection(12);
  const evening = sunDirection(17);
  const midnight = sunDirection(0);
  // Local axes: x = east, z = south.
  assert.ok(morning.x > 0.5 && morning.y > 0);
  assert.ok(noon.z > 0 && Math.abs(noon.x) < 1e-9 && noon.y > 0.8);
  assert.ok(evening.x < -0.5 && evening.y > 0);
  assert.ok(midnight.y < 0);
  assert.ok(Math.abs(noon.length() - 1) < 1e-9);
});

test("facade walls face outwards, carry facade attributes and the door wall flag", () => {
  const world = new GameWorld(null, null, {});
  world.origin = { lon: 0, lat: 0 };
  const footprint = [{ x: 0, z: 0 }, { x: 0, z: 10 }, { x: 20, z: 10 }, { x: 20, z: 0 }];
  const geometry = world.buildWallGeometry(footprint, { id: 7, height: 9 }, 0xd9cfb8, "house");
  const position = geometry.attributes.position;
  const normal = geometry.attributes.normal;
  assert.equal(position.count, 4 * 6);
  for (let index = 0; index < position.count; index++) {
    const outward = (position.getX(index) - 10) * normal.getX(index) + (position.getZ(index) - 5) * normal.getZ(index);
    assert.ok(outward > 0, `wall vertex ${index} faces inwards`);
  }
  // Triangle winding agrees with the normal (front faces are the outside).
  const a = new THREE.Vector3().fromBufferAttribute(position, 0);
  const b = new THREE.Vector3().fromBufferAttribute(position, 1);
  const c = new THREE.Vector3().fromBufferAttribute(position, 2);
  const face = b.sub(a).cross(c.sub(a)).normalize();
  assert.ok(face.dot(new THREE.Vector3().fromBufferAttribute(normal, 0)) > 0.99);

  const facade = geometry.attributes.facade;
  const flags = new Set();
  for (let index = 0; index < facade.count; index++) flags.add(facade.getW(index));
  // Plaster (0) + windows (4), one of the walls also has the door (8).
  assert.deepEqual([...flags].sort((x, y) => x - y), [4, 12]);
  assert.equal(geometry.attributes.windowParams.getW(0), 9);
});

test("facade shader measures window and facade height from the building floor", () => {
  const material = new THREE.MeshStandardMaterial();
  material.userData.shader = "facade";
  applyMaterialShader(material);
  const shader = {
    uniforms: {},
    vertexShader: "#include <begin_vertex>",
    fragmentShader: [
      "#include <color_fragment>",
      "#include <roughnessmap_fragment>",
      "#include <metalnessmap_fragment>",
      "#include <emissivemap_fragment>",
    ].join("\n"),
  };

  material.onBeforeCompile(shader);

  assert.match(shader.vertexShader, /vPszY = uv\.y;/);
});

test("impostor cards cover the model from every angle", () => {
  const box = new THREE.BoxGeometry(2, 6, 4).translate(0, 3, 0);
  const bounds = impostorBounds([{ geometry: box }]);
  assert.ok(Math.abs(bounds.width - 2 * Math.hypot(1, 2)) < 1e-6);
  assert.equal(bounds.height, 6);
  assert.equal(bounds.centerY, 3);
});

test("material shader names survive the trip from the worker", async () => {
  const material = new THREE.MeshStandardMaterial({ color: 0x777777 });
  material.userData.shader = "wet";
  const scene = new THREE.Group();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material));
  const detail = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  detail.userData.detail = true;
  scene.add(detail);
  const { payload } = serializeScene(scene);
  const group = await createSceneDeserializer({ textures: {}, resolveShared: null })(payload);
  const [mesh, detailMesh] = group.children;
  assert.equal(mesh.material.userData.shader, "wet");
  assert.equal(typeof mesh.material.onBeforeCompile, "function");
  assert.deepEqual(group.userData.detailObjects, [detailMesh]);
  // Installing twice is a no-op (cached programs stay valid).
  const hook = mesh.material.onBeforeCompile;
  applyMaterialShader(mesh.material);
  assert.equal(mesh.material.onBeforeCompile, hook);
});

test("an L-shaped footprint splits at its inner corner into two rectangles", async () => {
  const { splitLShape, simplifyFootprint } = await import("../client/world.js");
  for (const ring of [
    [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 4 }, { x: 4, z: 4 }, { x: 4, z: 10 }, { x: 0, z: 10 }],
    [{ x: 0, z: 10 }, { x: 4, z: 10 }, { x: 4, z: 4 }, { x: 10, z: 4 }, { x: 10, z: 0 }, { x: 0, z: 0 }],
  ]) {
    const parts = splitLShape(ring);
    assert.equal(parts.length, 2);
    const areas = parts.map((part) => Math.abs(part.reduce((sum, point, index) => {
      const next = part[(index + 1) % part.length];
      return sum + point.x * next.z - next.x * point.z;
    }, 0)) / 2);
    assert.equal(areas[0] + areas[1], 64);
    assert.ok(areas[0] >= areas[1]);
  }
  // Collinear points along a wall are dropped.
  const square = simplifyFootprint([{ x: 0, z: 0 }, { x: 5, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }, { x: 0, z: 10 }]);
  assert.equal(square.length, 4);
});

test("every roof shape builds upward-facing planes over the footprint with an overhang", () => {
  const world = new GameWorld(null, null, {});
  const footprint = [{ x: 0, z: 0 }, { x: 12, z: 0 }, { x: 12, z: 8 }, { x: 0, z: 8 }];
  for (const shape of ["gabled", "hipped", "half-hipped", "pyramidal", "skillion", "saltbox"]) {
    const roof = world.createPitchedRoof(footprint, 6, null, shape, { overhang: 0.4, pitch: 0.7 });
    assert.ok(roof, shape);
    const position = roof.roof.attributes.position;
    const normal = roof.roof.attributes.normal;
    let minX = Infinity;
    let maxY = -Infinity;
    for (let index = 0; index < position.count; index++) {
      assert.ok(normal.getY(index) > 0, `${shape}: roof plane faces down`);
      minX = Math.min(minX, position.getX(index));
      maxY = Math.max(maxY, position.getY(index));
    }
    assert.ok(minX < -0.3, `${shape}: no overhang`);
    assert.ok(Math.abs(maxY - roof.ridgeY) < 0.5 && roof.ridgeY > 7, shape);
    if (shape === "hipped" || shape === "pyramidal") assert.equal(roof.gables.attributes.position.count, 0);
  }
  const lShape = world.createCompoundRoof(
    [{ x: 0, z: 0 }, { x: 12, z: 0 }, { x: 12, z: 5 }, { x: 5, z: 5 }, { x: 5, z: 12 }, { x: 0, z: 12 }],
    6, null, "gabled", { overhang: 0.3, pitch: 0.7 }
  );
  assert.ok(lShape?.roof.attributes.position.count > 0);
});
