import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { seasonOfDate } from "../client/environment.js";
import { GameWorld, edgeWarpOffset, fieldCrop, polygonEdgeStrip, valueNoise2, warpRing } from "../client/world.js";

// A 100 × 40 m field, clockwise and counter-clockwise in (x, z).
const field = [{ x: 0, z: 0 }, { x: 100, z: 0 }, { x: 100, z: 40 }, { x: 0, z: 40 }];

test("a field keeps its crop and sows rows along its longest edge", () => {
  const crop = fieldCrop(field);
  assert.deepEqual(fieldCrop(field.map((point) => ({ ...point }))), crop);
  assert.ok(Number.isInteger(crop.crop) && crop.crop >= 0 && crop.crop <= 4);
  assert.ok(Math.abs(Math.abs(crop.dirX) - 1) < 1e-9 && Math.abs(crop.dirZ) < 1e-9);
  // Different fields get different crops: all five appear over many fields.
  const crops = new Set();
  for (let i = 0; i < 200; i++) crops.add(fieldCrop(field.map((point) => ({ x: point.x + i * 137, z: point.z + i * 59 }))).crop);
  assert.equal(crops.size, 5);
});

test("edge strips run inside the polygon for margins and outside for banks, either winding", () => {
  for (const ring of [field, [...field].reverse()]) {
    for (const [width, inside] of [[2, true], [-3, false]]) {
      const quads = polygonEdgeStrip(ring, width);
      assert.equal(quads.length, 4);
      for (const quad of quads) {
        const inner = { x: (quad[2].x + quad[3].x) / 2, z: (quad[2].z + quad[3].z) / 2 };
        const isInside = inner.x > 0 && inner.x < 100 && inner.z > 0 && inner.z < 40;
        assert.equal(isInside, inside);
      }
    }
  }
  // Only edges whose midpoint the tile keeps.
  assert.equal(polygonEdgeStrip(field, 2, (x) => x < 10).length, 1);
});

test("value noise is smooth and stays within 0–1", () => {
  for (let i = 0; i < 500; i++) {
    const value = valueNoise2(i * 0.37, i * 0.11);
    assert.ok(value >= 0 && value <= 1);
    assert.ok(Math.abs(valueNoise2(i * 0.37 + 0.001, i * 0.11) - value) < 0.01);
  }
});

test("meteorological seasons follow the calendar", () => {
  assert.equal(seasonOfDate(new Date(2026, 0, 15)), "winter");
  assert.equal(seasonOfDate(new Date(2026, 2, 1)), "spring");
  assert.equal(seasonOfDate(new Date(2026, 6, 10)), "summer");
  assert.equal(seasonOfDate(new Date(2026, 9, 31)), "autumn");
  assert.equal(seasonOfDate(new Date(2026, 11, 3)), "winter");
});

test("grass grows wild on field margins and meadows, not on the crop or in town lawns", () => {
  const world = new GameWorld(new THREE.Scene(), {});
  world.mapWays = [];
  world.mapBuildings = [];
  world.geoToLocal = (lon, lat) => ({ x: lon, z: lat });
  const area = (kind, points) => ({ kind, points: points.map(({ x, z }) => ({ lon: x, lat: z })) });
  const box = (x, z, w, d) => [{ x, z }, { x: x + w, z }, { x: x + w, z: z + d }, { x, z: z + d }, { x, z }];
  world.mapAreas = [
    area("farmland", box(0, 0, 100, 40)),
    area("grass", box(0, 100, 20, 20)),
    area("park", box(200, 0, 100, 100)),
  ];
  world.buildContextAreaGrid(world.mapAreas);
  assert.equal(world.grassAt(50, 20), -1, "the crop itself has no grass tufts");
  assert.ok(world.grassAt(50, 1) > 0.5, "the margin is wild");
  assert.equal(world.grassAt(10, 110), 0, "a small lawn is mown");
  assert.equal(world.grassAt(250, 50), 0, "parks are mown");
  assert.ok(world.grassAt(-500, -500) >= 0, "open ground has grass");
});

test("natural edges are warped by a position-only field: shared edges match, nothing folds", () => {
  const ring = [{ x: 0, z: 0 }, { x: 80, z: 0 }, { x: 80, z: 60 }, { x: 0, z: 60 }];
  assert.equal(warpRing(ring, 0), ring);
  const warped = warpRing([...ring, ring[0]], 2.4);
  assert.ok(warped.length > 60, "edges are subdivided");
  let moved = 0;
  for (const point of warped) {
    const offset = edgeWarpOffset(point.x, point.z);
    assert.ok(Math.abs(offset.x) <= 1 && Math.abs(offset.z) <= 1);
    moved = Math.max(moved, Math.min(Math.abs(point.z), Math.abs(point.z - 60), Math.abs(point.x), Math.abs(point.x - 80)));
  }
  assert.ok(moved > 0.3 && moved <= 2.4 * Math.SQRT2, "edges wander, but not far");
  // The same edge walked the other way (a neighbouring tile piece) gets the same points.
  const left = warpRing([{ x: 0, z: 0 }, { x: 40, z: 0 }, { x: 40, z: 30 }], 2);
  const right = warpRing([{ x: 40, z: 30 }, { x: 40, z: 0 }, { x: 80, z: 0 }], 2);
  const key = (point) => `${point.x.toFixed(6)}:${point.z.toFixed(6)}`;
  const rightKeys = new Set(right.map(key));
  const shared = left.filter((point) => rightKeys.has(key(point)));
  assert.ok(shared.length >= 9, "the shared edge x = 40 is warped identically");
});

test("trees keep out of ponds and streams, islands stay dry", () => {
  const world = new GameWorld(new THREE.Scene(), {});
  world.geoToLocal = (lon, lat) => ({ x: lon, z: lat });
  const geo = (points) => points.map(({ x, z }) => ({ lon: x, lat: z }));
  const box = (x, z, w, d) => [{ x, z }, { x: x + w, z }, { x: x + w, z: z + d }, { x, z: z + d }, { x, z }];
  world.mapAreas = [{ kind: "water", points: geo(box(0, 0, 100, 100)), holes: [geo(box(40, 40, 20, 20))] }];
  world.mapWaterways = [{ width: 4, points: geo([{ x: 200, z: 0 }, { x: 200, z: 100 }]) }];
  assert.ok(world.isWaterAt(20, 20));
  assert.ok(!world.isWaterAt(50, 50, 1.5), "the island is dry");
  assert.ok(!world.isWaterAt(-20, 50, 1.5));
  assert.ok(world.isWaterAt(-0.5, 50, 4), "the bank keeps a clearance");
  assert.ok(world.isWaterAt(201, 50) && !world.isWaterAt(206, 50, 1.5), "streams count by their width");
});
