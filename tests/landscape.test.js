import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { seasonOfDate } from "../client/environment.js";
import { GameWorld, fieldCrop, polygonEdgeStrip, valueNoise2 } from "../client/world.js";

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
