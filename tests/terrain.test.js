import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { createTerrain } from "../client/terrain.js";
import { GameWorld, tessellateGeometry } from "../client/world.js";
import { fillGaps, readTiff, toCs92 } from "../scripts/terrain-data.mjs";

test("EPSG:2180 projection puts the central meridian on the false easting", () => {
  const { easting, northing } = toCs92(19, 52);
  assert.ok(Math.abs(easting - 500000) < 0.01);
  assert.ok(Math.abs(northing - 459309.2) < 0.5);
  // East of the central meridian is east, north is north.
  assert.ok(toCs92(19.1, 52).easting > 500000);
  assert.ok(toCs92(19, 52.1).northing > northing);
});

/** A minimal little-endian float32 TIFF with one strip. */
function makeTiff(width, height, values) {
  const entries = [
    [256, 3, 1, width], [257, 3, 1, height], [258, 3, 1, 32], [259, 3, 1, 1],
    [273, 4, 1, 0], [277, 3, 1, 1], [278, 3, 1, height], [339, 3, 1, 3],
  ];
  const ifd = 8;
  const dataOffset = ifd + 2 + entries.length * 12 + 4;
  const buffer = Buffer.alloc(dataOffset + values.length * 4);
  buffer.write("II", 0, "latin1");
  buffer.writeUInt16LE(42, 2);
  buffer.writeUInt32LE(ifd, 4);
  buffer.writeUInt16LE(entries.length, ifd);
  entries.forEach(([tag, type, count, value], index) => {
    const at = ifd + 2 + index * 12;
    buffer.writeUInt16LE(tag, at);
    buffer.writeUInt16LE(type, at + 2);
    buffer.writeUInt32LE(count, at + 4);
    if (tag === 273) buffer.writeUInt32LE(dataOffset, at + 8);
    else if (type === 3) buffer.writeUInt16LE(value, at + 8);
    else buffer.writeUInt32LE(value, at + 8);
  });
  values.forEach((value, index) => buffer.writeFloatLE(value, dataOffset + index * 4));
  return buffer;
}

test("the TIFF reader returns float32 samples row by row", () => {
  const tiff = readTiff(makeTiff(3, 2, [1, 2, 3, 4.5, 5, 6]));
  assert.equal(tiff.width, 3);
  assert.equal(tiff.height, 2);
  assert.deepEqual(Array.from(tiff.data), [1, 2, 3, 4.5, 5, 6]);
});

test("gaps in the elevation model are filled from neighbours", () => {
  const data = new Float32Array([1, NaN, 3, NaN, NaN, NaN, 7, 8, 9]);
  assert.equal(fillGaps(data, 3, 3), 0);
  assert.ok(data.every(Number.isFinite));
  assert.equal(data[1], 2);
});

test("terrain heights interpolate bilinearly and bridges lay a straight deck", () => {
  // 3 × 3 grid at 10 m: a valley along z = 10 (row 1) 2 m below its sides.
  const meta = { cellSize: 10, x0: 0, z0: 0, width: 3, height: 3, scale: 0.01 };
  const samples = new Int16Array([0, 0, 0, -200, -200, -200, 0, 0, 0]);
  const terrain = createTerrain(meta, samples);
  assert.equal(terrain.heightAt(5, 0), 0);
  assert.equal(terrain.heightAt(5, 10), -2);
  assert.equal(terrain.heightAt(5, 5), -1);
  // Outside the grid the edge value holds.
  assert.equal(terrain.heightAt(-50, 10), -2);
  // A bridge across the valley from z = 0 to z = 20.
  terrain.setBridges([{ points: [{ x: 10, z: 0 }, { x: 10, z: 20 }], halfWidth: 3 }]);
  assert.equal(terrain.surfaceHeight(10, 10), 0);
  assert.equal(terrain.surfaceHeight(12, 10), 0);
  assert.equal(terrain.surfaceHeight(18, 10), -2, "beside the deck the ground stays");
  assert.equal(createTerrain(null, null).heightAt(123, 456), 0);
});

test("long triangles are split so they can follow the terrain", () => {
  const geometry = new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2);
  const result = tessellateGeometry(geometry, 5);
  const positions = result.attributes.position;
  assert.ok(positions.count > 6 * 16);
  let area = 0;
  for (let index = 0; index < positions.count; index += 3) {
    const a = new THREE.Vector3().fromBufferAttribute(positions, index);
    const b = new THREE.Vector3().fromBufferAttribute(positions, index + 1);
    const c = new THREE.Vector3().fromBufferAttribute(positions, index + 2);
    for (const [p, q] of [[a, b], [b, c], [c, a]]) assert.ok(p.distanceTo(q) <= 5 + 1e-9);
    area += b.clone().sub(a).cross(c.clone().sub(a)).length() / 2;
  }
  assert.ok(Math.abs(area - 1600) < 1e-6);
  // Short geometry is returned as it is.
  const small = new THREE.PlaneGeometry(2, 2);
  assert.equal(tessellateGeometry(small, 5), small);
});

/** A world whose terrain rows (along x, 10 m apart) are `profile` metres high. */
function worldOn(profile) {
  const world = new GameWorld(new THREE.Scene(), {});
  world.mapWays = [];
  world.mapRailways = [];
  world.mapBuildings = [];
  world.geoToLocal = (lon, lat) => ({ x: lon, z: lat });
  world.buildContextAreaGrid([]);
  const width = profile.length;
  const samples = new Int16Array(width * 3);
  for (let row = 0; row < 3; row++) profile.forEach((height, column) => { samples[row * width + column] = height * 100; });
  world.setTerrain(createTerrain({ cellSize: 10, x0: 0, z0: -10, width, height: 3, scale: 0.01 }, samples));
  const colliders = [];
  world.physics = { addTrimesh: (positions) => colliders.push(positions) };
  return { world, colliders };
}

const yRange = (geometry) => {
  geometry.computeBoundingBox();
  return [geometry.boundingBox.min.y, geometry.boundingBox.max.y];
};

test("a building on a slope stands level on its highest corner, with a plinth below", () => {
  const { world, colliders } = worldOn([0, 1, 2, 3]);
  world.addBuildings([{
    id: 7, kind: "house", height: 6, roofShape: "flat",
    points: [{ lon: 2, lat: -4 }, { lon: 14, lat: -4 }, { lon: 14, lat: 4 }, { lon: 2, lat: 4 }, { lon: 2, lat: -4 }],
  }]);
  const walls = world.scene.children.find((child) => child.material?.userData?.shader === "facade");
  const [low, high] = yRange(walls.geometry);
  assert.ok(low >= 1.4 - 1e-6 && low < 1.45, `floor at the highest ground (${low})`);
  assert.ok(high >= 1.4 + 6 - 1e-6);
  const plinth = world.scene.getObjectByName("plinths");
  assert.ok(plinth, "the lower side gets a plinth");
  assert.ok(yRange(plinth.geometry)[0] < 0.2 - 0.1);
  // Walls and plinth collide at their own heights (the tile worker no longer lifts them).
  assert.ok(colliders.length >= 2);
  assert.ok(Math.min(...colliders[0].filter((_, index) => index % 3 === 1)) < 0.2);
});

test("a bridge has a slab, railings, abutments and a deck collider over the gap", () => {
  // A valley 3 m deep between banks at x = 0 and x = 40.
  const { world, colliders } = worldOn([0, -2, -3, -2, 0]);
  const way = { id: 1, type: "residential", width: 6, bridge: true, points: [{ lon: 0, lat: 0 }, { lon: 40, lat: 0 }] };
  world.mapWays = [way];
  world.setTerrain(world.terrain);
  assert.equal(world.surfaceHeight(20, 0), 0, "the deck runs level between the banks");
  assert.equal(world.surfaceHeight(20, 8), -3, "beside it is the valley floor");
  world.addBridges([way], []);
  const slab = world.scene.getObjectByName("bridges");
  const railings = world.scene.getObjectByName("bridgeRailings");
  assert.ok(slab && railings);
  const [low, high] = yRange(slab.geometry);
  // Abutments stand where the span opens, from under the slab down into the bank.
  assert.ok(low < -0.75 - 0.3, "abutments reach below the slab into the bank");
  assert.ok(Math.abs(high - 0.22) < 1e-6, "cornice above the deck");
  assert.ok(yRange(railings.geometry)[1] > 1.2);
  assert.equal(colliders.length, 1);
  const heights = colliders[0].filter((_, index) => index % 3 === 1);
  assert.ok(Math.min(...heights) > -0.01, "the car drives on the deck, not in the valley");
});
