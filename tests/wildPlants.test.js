import assert from "node:assert/strict";
import test from "node:test";
import { bushGeometry, clumpNoise, gridSpots, inClump, lineSpots, reedTuftGeometry, ringSpots } from "../client/wildPlants.js";

const square = [{ x: 0, z: 0 }, { x: 40, z: 0 }, { x: 40, z: 40 }, { x: 0, z: 40 }];
const inside = (p) => p.x > 0 && p.x < 40 && p.z > 0 && p.z < 40;

test("ring spots go outside for positive offsets and inside for negative ones, either winding", () => {
  for (const ring of [square, [...square].reverse()]) {
    const out = ringSpots(ring, 2, () => 1.5);
    const into = ringSpots(ring, 2, () => -1.5);
    assert.equal(out.length, 80);
    assert.ok(out.every((spot) => !inside(spot)));
    assert.ok(into.every((spot) => inside(spot)));
  }
});

test("spots along an edge do not depend on the direction it is walked", () => {
  const key = (spot) => `${spot.x.toFixed(4)}:${spot.z.toFixed(4)}`;
  const forward = new Set(lineSpots([{ x: 0, z: 0 }, { x: 30, z: 12 }], 1.3, () => 2).map(key));
  const backward = lineSpots([{ x: 30, z: 12 }, { x: 0, z: 0 }], 1.3, () => 2).map(key);
  assert.equal(backward.length, forward.size);
  assert.ok(backward.every((spot) => forward.has(spot)));
});

test("clumps cover roughly the asked share and grid spots are world-aligned", () => {
  for (const cover of [0.2, 0.5, 0.8]) {
    let hits = 0;
    const samples = 20000;
    for (let i = 0; i < samples; i++) if (inClump((i % 200) * 3.1, Math.floor(i / 200) * 2.9, 12, cover, 3)) hits++;
    assert.ok(Math.abs(hits / samples - cover) < 0.17, `cover ${cover}: ${hits / samples}`);
  }
  for (let i = 0; i < 200; i++) {
    const value = clumpNoise(i * 0.7, i * 1.3, 5);
    assert.ok(value >= 0 && value <= 1);
  }
  // A grid cut by a tile border gives the same spots on both sides.
  const whole = gridSpots(0, 100, 0, 50, 4, 7, () => true).length;
  const left = gridSpots(0, 50, 0, 50, 4, 7, () => true).length;
  const right = gridSpots(50.000001, 100, 0, 50, 4, 7, () => true).length;
  assert.equal(left + right, whole);
});

test("plant geometries are built with colours and stand on the ground", () => {
  for (const geometry of [reedTuftGeometry(), bushGeometry()]) {
    geometry.computeBoundingBox();
    assert.ok(geometry.attributes.color);
    assert.ok(geometry.boundingBox.min.y >= -1e-6);
    assert.ok(geometry.boundingBox.max.y > 0.5 && geometry.boundingBox.max.y < 1.2);
  }
});
