import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { createTerrain, deckProfile } from "../client/terrain.js";
import { GameWorld, bridgeSlab, tessellateGeometry, wayLevel } from "../client/world.js";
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
  terrain.setBridges([{ points: [{ x: 10, z: 0 }, { x: 10, z: 20 }], heights: [0, 0], halfWidth: 3 }]);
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
  world.physics = { addTrimesh: (positions, _indices, options = {}) => colliders.push(Object.assign(positions, { ground: !!options.ground })) };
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
  const buildings = world.scene.getObjectByName("buildings");
  const position = buildings.geometry.attributes.position;
  const surface = buildings.geometry.attributes.surface;
  let wallLow = Infinity;
  let wallHigh = -Infinity;
  let plinthLow = Infinity;
  for (let index = 0; index < position.count; index++) {
    if (surface.getX(index) === 0) {
      wallLow = Math.min(wallLow, position.getY(index));
      wallHigh = Math.max(wallHigh, position.getY(index));
    } else if (surface.getX(index) === 2) {
      plinthLow = Math.min(plinthLow, position.getY(index));
    }
  }
  assert.ok(wallLow >= 1.4 - 1e-6 && wallLow < 1.45, `floor at the highest ground (${wallLow})`);
  assert.ok(wallHigh >= 1.4 + 6 - 1e-6);
  assert.ok(plinthLow < 0.2 - 0.1, "the lower side gets a plinth down into the ground");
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
  assert.equal(world.terrain.surfaceHeight(20, 0), 0, "the deck runs level between the banks");
  assert.equal(world.terrain.surfaceHeight(20, 8), -3, "beside it is the valley floor");
  world.addBridges([way], []);
  const slab = world.scene.getObjectByName("bridges");
  const railings = world.scene.getObjectByName("bridgeRailings");
  assert.ok(slab && railings);
  const [low, high] = yRange(slab.geometry);
  // Abutments stand where the span opens, from under the slab down into the bank.
  assert.ok(low < -0.75 - 0.3, "abutments reach below the slab into the bank");
  assert.ok(Math.abs(high - 0.22) < 1e-6, "cornice above the deck");
  assert.ok(yRange(railings.geometry)[1] > 1.2);
  // The deck surface (ground group) and its railings as walls, the only part the car hits.
  assert.equal(colliders.length, 2);
  const deck = colliders.find((collider) => collider.ground);
  const walls = colliders.find((collider) => !collider.ground);
  assert.ok(deck && walls);
  const heights = deck.filter((_, index) => index % 3 === 1);
  assert.ok(Math.min(...heights) > -0.01, "the deck collider runs on the deck, not in the valley");
  assert.ok(Math.max(...walls.filter((_, index) => index % 3 === 1)) > 1.2, "railings are walls");
});

test("1 m patches replace the 10 m grid inside and blend into it at their border", () => {
  // Flat 10 m grid at 0; one 41 × 41 m patch with a 6 m deep cutting along x = 20.
  const meta = {
    cellSize: 10, x0: 0, z0: 0, width: 7, height: 7, scale: 0.01,
    detail: { cellSize: 1, patches: [{ x0: 0, z0: 0, width: 41, height: 41, offset: 0 }] },
  };
  const detail = new Int16Array(41 * 41);
  for (let row = 0; row < 41; row++) for (let column = 18; column <= 22; column++) detail[row * 41 + column] = -600;
  const terrain = createTerrain(meta, new Int16Array(49), detail);
  assert.equal(terrain.heightAt(20, 20), -6, "deep inside the patch: the 1 m model");
  assert.equal(terrain.heightAt(20, 0), 0, "on the patch border: the 10 m grid");
  assert.ok(terrain.heightAt(20, 6) < -1 && terrain.heightAt(20, 6) > -6, "blended in between");
  assert.equal(terrain.heightAt(55, 20), 0, "outside the patch");
  assert.ok(terrain.hasDetail({ minX: 30, maxX: 60, minZ: 30, maxZ: 60 }));
  assert.ok(!terrain.hasDetail({ minX: 41, maxX: 60, minZ: 0, maxZ: 60 }));
});

test("a deck profile runs straight and crests just enough for the clearance beneath", () => {
  const lengths = [0, 25, 50, 75, 100];
  assert.deepEqual(deckProfile(lengths, 0, 4), [0, 1, 2, 3, 4]);
  // A road at 0 m in the middle needs the deck at 4.7 + 1.4 m there.
  const heights = deckProfile(lengths, 0, 0, [{ at: 50, height: 6.1 }]);
  assert.ok(Math.abs(heights[2] - 6.1) < 1e-9);
  assert.equal(heights[0], 0);
  assert.equal(heights[4], 0);
  assert.ok(heights[1] > 0 && heights[1] < heights[2]);
  // Already high enough: unchanged.
  assert.deepEqual(deckProfile(lengths, 8, 8, [{ at: 50, height: 6.1 }]), [8, 8, 8, 8, 8]);
});

test("a viaduct clears the road beneath it and its decks follow their own layer", () => {
  // Level ground; a 320 m viaduct (layer 1: long enough to climb at most 8 %) over a road
  // crossing its middle, and a long footbridge (layer 2) crossing over the viaduct.
  const { world } = worldOn(new Array(14).fill(0));
  const node = (lon, lat) => ({ lon, lat });
  const bridge = { id: 1, type: "primary", width: 8, bridge: true, layer: 1, points: [node(10, 0), node(330, 0)] };
  const road = { id: 2, type: "primary", width: 8, points: [node(170, -9), node(170, 9)] };
  const approach = { id: 3, type: "primary", width: 8, points: [node(0, 0), node(10, 0)] };
  const footbridge = { id: 4, type: "footway", width: 2, bridge: true, layer: 2, points: [node(250, -160), node(250, 160)] };
  world.mapWays = [bridge, road, approach, footbridge];
  world.mapWaterways = [];
  world.setTerrain(world.terrain);
  const deck = (x, z, layer) => world.terrain.bridgeHeightAt(x, z, layer);
  assert.ok(Math.abs(deck(10, 0, 1)) < 1e-6, "the bridge starts on the ground");
  assert.ok(deck(170, 0, 1) >= 4.7 + bridgeSlab(bridge) - 0.05, "clearance over the road");
  assert.ok(deck(250, 0, 2) >= deck(250, 0, 1) + 2.6, "the footbridge clears the deck beneath");
  assert.ok((deck(14, 0, 1) - deck(10, 0, 1)) / 4 <= 0.08 + 1e-6, "no steeper than 8 %");
  assert.equal(wayLevel(road), 0);
  assert.equal(wayLevel(footbridge), 2);
  // Separate carriageways per level: ground roads and bridge layers.
  world.buildRoadNetwork(world.mapWays);
  assert.deepEqual([...world.levelNetworks.keys()].sort(), [0, 1, 2]);
  assert.ok(world.levelNetworks.get(0).distance(170, 0) < 0, "the road beneath is on the ground level");
  assert.ok(world.levelNetworks.get(1).distance(170, 0) < 0, "the bridge is on level 1");
  assert.ok(world.levelNetworks.get(0).distance(40, 0) > 0, "the bridge is not on the ground level");
  // Things on the bridge stand on its deck, things beside the road beneath on the ground.
  assert.ok(Math.abs(world.surfaceHeight(30, 0) - deck(30, 0, 1)) < 1e-6);
  assert.equal(world.surfaceHeight(170, 6), 0);
  // A car (nearY) on the deck follows it; one on the road beneath stays on the road.
  assert.ok(Math.abs(world.surfaceHeight(170, 0, deck(170, 0, 1) + 0.5) - deck(170, 0, 1)) < 1e-6);
  assert.equal(world.surfaceHeight(170, 0, 0.5), 0);
});

test("an embankment fill restores the road over an underpass pit", () => {
  // 10 m grid, flat at 0 except a 6 m pit along x = 50 (the underpass the model left).
  const width = 11;
  const samples = new Int16Array(width * width);
  for (let row = 0; row < width; row++) samples[row * width + 5] = -600;
  const terrain = createTerrain({ cellSize: 10, x0: 0, z0: 0, width, height: width, scale: 0.01 }, samples);
  assert.ok(terrain.heightAt(50, 50) < -5);
  terrain.setFills([{ points: [{ x: 30, z: 50 }, { x: 70, z: 50 }], heights: [0, 0], halfWidth: 5 }]);
  assert.ok(Math.abs(terrain.heightAt(50, 50)) < 1e-9, "crown restored");
  assert.ok(Math.abs(terrain.heightAt(50, 54)) < 1e-9, "full width of the crown");
  const slope = terrain.heightAt(50, 58);
  assert.ok(slope < 0 && slope > -6, "slope beside the crown");
  assert.ok(terrain.heightAt(50, 80) < -5, "the underpass beyond the embankment stays");
});

test("a bridge starts at the height of the road leading onto it, not in the abutment's gap", () => {
  // Embankments at 3 m either side; the model dips at the bridge ends (x = 50, 110), where it
  // lost the abutments with the bridge.
  const { world } = worldOn([3, 3, 3, 3, 3, 1, 0, 0, 0, 0, 0, 1, 3, 3, 3, 3]);
  const node = (lon, lat) => ({ lon, lat });
  const bridge = { id: 1, type: "primary", width: 8, bridge: true, points: [node(50, 0), node(110, 0)] };
  const west = { id: 2, type: "primary", width: 8, points: [node(0, 0), node(50, 0)] };
  const east = { id: 3, type: "primary", width: 8, points: [node(110, 0), node(150, 0)] };
  world.mapWays = [bridge, west, east];
  world.mapWaterways = [];
  world.setTerrain(world.terrain);
  const deck = (x) => world.terrain.bridgeHeightAt(x, 0, 1);
  assert.ok(deck(50) > 2.6 && deck(110) > 2.6, `deck ends ${deck(50).toFixed(2)}, ${deck(110).toFixed(2)}`);
  // The approach is filled up to the deck: no dip where the road meets the bridge.
  for (const x of [44, 47, 49]) assert.ok(Math.abs(world.heightAt(x, 0) - deck(50)) < 0.3, `approach at ${x}`);
  // Beneath the deck the ground stays below the slab.
  assert.ok(world.heightAt(56, 0) < deck(56) - 0.2);
});
