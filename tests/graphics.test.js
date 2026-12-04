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
  const style = {
    archetype: "house", material: 0, wall: 0xd9cfb8, accent: 0xeeeeee, trim: 0, ornament: 0, window: 0,
    spacing: 4, windowWidth: 1.1, windowHeight: 1.3, storey: 3, windows: true,
  };
  const geometry = world.buildWallGeometry(footprint, { id: 7, height: 9 }, style, "house");
  const position = geometry.attributes.position;
  const normal = geometry.attributes.normal;
  assert.equal(position.count, 4 * 6);
  for (let index = 0; index < position.count; index++) {
    const outward = (position.getX(index) - 10) * normal.getX(index) + (position.getZ(index) - 5) * normal.getZ(index);
    assert.ok(outward > 0, `wall vertex ${index} faces inwards`);
  }
  // Triangle winding agrees with the normal (front faces are the outside).
  for (let index = 0; index < position.count; index += 3) {
    const a = new THREE.Vector3().fromBufferAttribute(position, index);
    const b = new THREE.Vector3().fromBufferAttribute(position, index + 1);
    const c = new THREE.Vector3().fromBufferAttribute(position, index + 2);
    const face = b.sub(a).cross(c.sub(a)).normalize();
    assert.ok(face.dot(new THREE.Vector3().fromBufferAttribute(normal, index)) > 0.99);
  }
  // Flipped-tangent flag: the direction of increasing t is (-n.z, n.x) unless flag 32 is set.
  const facade = geometry.attributes.facade;
  const uv = geometry.attributes.uv;
  for (let index = 0; index < position.count; index += 6) {
    const flags = facade.getW(index);
    const sign = flags & 32 ? -1 : 1;
    const tx = -normal.getZ(index) * sign;
    const tz = normal.getX(index) * sign;
    // Along the wall: positions move the way t grows.
    for (let k = 1; k < 6; k++) {
      const dt = uv.getX(index + k) - uv.getX(index);
      const along = (position.getX(index + k) - position.getX(index)) * tx + (position.getZ(index + k) - position.getZ(index)) * tz;
      assert.ok(Math.abs(dt - along) < 1e-4, "t follows the wall tangent");
    }
  }
  // Plaster (0) with windows (8) everywhere; exactly one wall carries the door (16).
  const walls = new Map();
  for (let index = 0; index < facade.count; index += 6) walls.set(index, facade.getW(index));
  assert.ok([...walls.values()].every((flags) => (flags & 7) === 0 && flags & 8));
  assert.equal([...walls.values()].filter((flags) => flags & 16).length, 1);
  assert.equal(geometry.attributes.windowParams.getW(0), 9);
  assert.equal(geometry.attributes.surface.getX(0), 0);
});

test("building styles vary between buildings of one kind and keep tagged materials", async () => {
  const { buildingStyle, WALL } = await import("../client/buildingStyle.js");
  const context = { house: true, shed: false, area: 120, dense: 0 };
  const walls = new Set();
  const roofs = new Set();
  for (let id = 1; id <= 60; id++) {
    const style = buildingStyle({ id, height: 6.5 }, "house", context);
    walls.add(style.wall);
    roofs.add(style.roof);
    assert.equal(style.archetype, "house");
  }
  assert.ok(walls.size > 25 && roofs.size > 20, `only ${walls.size} wall and ${roofs.size} roof colours`);
  const brick = buildingStyle({ id: 3, height: 6.5, buildingMaterial: "brick" }, "house", context);
  assert.equal(brick.material, WALL.brick);
  const tagged = buildingStyle({ id: 3, height: 6.5, color: 0x123456, colorTagged: true }, "house", context);
  assert.equal(tagged.wall, 0x123456);
  // A compact block of tall buildings is an old town; a lone one is not.
  assert.equal(buildingStyle({ id: 9, height: 12 }, "yes", { area: 300, dense: 12 }).archetype, "tenement");
  assert.notEqual(buildingStyle({ id: 9, height: 12 }, "yes", { area: 300, dense: 1 }).archetype, "tenement");
});

test("a tile's buildings merge into one mesh plus one near-detail mesh with one material", () => {
  const world = new GameWorld(new THREE.Scene(), null, {});
  world.geoToLocal = (lon, lat) => ({ x: lon, z: lat });
  const ring = (x, z, w, d) => [
    { lon: x, lat: z }, { lon: x + w, lat: z }, { lon: x + w, lat: z + d }, { lon: x, lat: z + d }, { lon: x, lat: z },
  ];
  world.mapBuildings = [];
  world.addBuildings([
    { id: 1, kind: "house", height: 6, points: ring(0, 0, 10, 8) },
    { id: 2, kind: "apartments", height: 15, roofShape: "flat", points: ring(30, 0, 40, 12) },
    { id: 3, kind: "retail", height: 4, shop: "bakery", points: ring(0, 30, 12, 9) },
  ]);
  const meshes = world.scene.children.filter((child) => child.isMesh);
  const buildings = meshes.filter((mesh) => mesh.name === "buildings");
  const details = meshes.filter((mesh) => mesh.name === "buildingDetails");
  assert.equal(buildings.length, 1);
  assert.equal(details.length, 1);
  assert.equal(buildings[0].material, details[0].material);
  assert.equal(buildings[0].material.userData.shader, "building");
  assert.equal(buildings[0].material.side, THREE.FrontSide);
  // Every roof triangle that is not an underside faces up; walls, roofs and plinths all there.
  const kinds = new Set(Array.from(buildings[0].geometry.attributes.surface.array.filter((_, index) => index % 4 === 0)));
  assert.ok(kinds.has(0) && kinds.has(1), "walls and roofs are in the merged mesh");
  const detailKinds = new Set(Array.from(details[0].geometry.attributes.surface.array.filter((_, index) => index % 4 === 0)));
  assert.ok(detailKinds.has(5) && detailKinds.has(6), "a door and the bakery's awning are details");
});

test("building shader measures window and facade height from the building floor", () => {
  const material = new THREE.MeshStandardMaterial();
  material.userData.shader = "building";
  applyMaterialShader(material);
  const shader = {
    uniforms: {},
    vertexShader: ["#include <begin_vertex>", "#include <project_vertex>"].join("\n"),
    fragmentShader: [
      "void main() {",
      "#include <map_fragment>",
      "#include <color_fragment>",
      "#include <roughnessmap_fragment>",
      "#include <metalnessmap_fragment>",
      "#include <emissivemap_fragment>",
    ].join("\n"),
  };

  material.onBeforeCompile(shader);

  // uv is in metres up from the floor on walls; it reaches the fragment stage unchanged.
  assert.match(shader.vertexShader, /vPszB = vec4\(uv, /);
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
