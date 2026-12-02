import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { clipRingToRect, splitPolylineToRect } from "../client/world.js";
import { createSceneDeserializer, serializeScene } from "../client/sceneTransfer.js";
import { splitIntoTiles } from "../scripts/osm-export.mjs";

const rect = { minX: 0, maxX: 10, minZ: 0, maxZ: 10 };

test("rings are clipped to the tile rectangle", () => {
  const square = [{ x: -5, z: -5 }, { x: 5, z: -5 }, { x: 5, z: 5 }, { x: -5, z: 5 }];
  const clipped = clipRingToRect(square, rect);
  const area = clipped.reduce((sum, point, index) => {
    const next = clipped[(index + 1) % clipped.length];
    return sum + point.x * next.z - next.x * point.z;
  }, 0) / 2;
  assert.equal(Math.abs(area), 25);
  assert.ok(clipped.every((point) => point.x >= 0 && point.x <= 10 && point.z >= 0 && point.z <= 10));
  assert.deepEqual(clipRingToRect([{ x: 20, z: 20 }, { x: 30, z: 20 }, { x: 30, z: 30 }], rect), []);
});

test("polylines are split into runs whose segments belong to the tile", () => {
  const local = [{ x: -5, z: 5 }, { x: 5, z: 5 }, { x: 15, z: 5 }, { x: 25, z: 5 }, { x: 8, z: 5 }];
  const geo = local.map((point, index) => ({ id: index }));
  const runs = splitPolylineToRect(geo, local, rect);
  // Segment midpoints: 0 (in), 10 (out: max edge is exclusive), 20 (out), 16.5 (out).
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].points.map((point) => point.id), [0, 1]);
});

test("splitIntoTiles assigns buildings by centre and lists neighbours as obstacles", () => {
  const origin = { lon: 19, lat: 50 };
  const metersToLon = 1 / (111320 * Math.cos(50 * Math.PI / 180));
  const ring = (x0, x1) => [
    { lon: 19 + x0 * metersToLon, lat: 50 - 1 / 111320 },
    { lon: 19 + x1 * metersToLon, lat: 50 - 1 / 111320 },
    { lon: 19 + x1 * metersToLon, lat: 50 - 5 / 111320 },
    { lon: 19 + x0 * metersToLon, lat: 50 - 5 / 111320 },
  ];
  const data = {
    origin,
    ways: [],
    areas: [],
    waterways: [],
    railways: [],
    barriers: [],
    powerLines: [],
    places: [],
    buildings: [{ id: 1, points: ring(250, 260) }],
    trees: [{ lon: 19 + 300 * metersToLon, lat: 50 - 3 / 111320 }],
    pois: [],
  };
  const { base, tiles } = splitIntoTiles(data, 256);
  assert.equal(base.buildings, undefined);
  assert.equal(tiles.get("0_0").buildings.length, 1);
  assert.equal(tiles.get("1_0").obstacles.length, 1);
  assert.equal(tiles.get("1_0").trees.length, 1);
  assert.ok(base.tiles.some((tile) => tile.x === 0 && tile.z === 0 && tile.file));
});

test("scene payload round-trips meshes, instances and texture tokens", async () => {
  const root = new THREE.Group();
  const material = new THREE.MeshStandardMaterial({ color: 0x336699, roughness: 0.4 });
  material.map = { isTextureToken: true, name: "facade" };
  const box = new THREE.BoxGeometry(1, 2, 3);
  const mesh = new THREE.Mesh(box, material);
  mesh.position.set(4, 5, 6);
  mesh.castShadow = true;
  const twin = new THREE.Mesh(box, material.clone());
  const instanced = new THREE.InstancedMesh(box, new THREE.MeshLambertMaterial(), 3);
  instanced.setMatrixAt(2, new THREE.Matrix4().makeTranslation(7, 0, 0));
  instanced.userData.treeBatch = { capacity: 3, castsShadows: true };
  root.add(mesh, twin, instanced);

  const { payload, transfer } = serializeScene(root);
  assert.equal(payload.geometries.length, 1, "shared geometry is sent once");
  assert.equal(payload.materials.length, 2, "equal materials are deduplicated");
  assert.ok(transfer.length >= 2);

  const textures = { facade: new THREE.Texture() };
  const group = await createSceneDeserializer({ textures, resolveShared: async () => null })(payload);
  const [restored, restoredTwin, restoredInstanced] = group.children;
  assert.deepEqual(restored.position.toArray(), [4, 5, 6]);
  assert.equal(restored.castShadow, true);
  assert.equal(restored.material, restoredTwin.material);
  assert.equal(restored.material.map, textures.facade);
  assert.equal(restored.material.color.getHex(), 0x336699);
  assert.equal(restoredInstanced.count, 3);
  assert.deepEqual(restoredInstanced.userData.treeBatch, { capacity: 3, castsShadows: true });
  const matrix = new THREE.Matrix4();
  restoredInstanced.getMatrixAt(2, matrix);
  assert.equal(matrix.elements[12], 7);
});
