import assert from "node:assert/strict";
import test from "node:test";
import { buildRoadNetwork } from "../client/roadNetwork.js";
import { buildPlots, createPlotZoneIndex, findMedianRails, gardenPath, gateInterval, houseDoor } from "../client/roadsideDetails.js";

// 1 unit of lon/lat = 1 m; z grows southwards like the game's local frame.
const toLocal = (lon, lat) => ({ x: lon, z: lat });
const way = (id, type, width, extra, ...points) => ({ id, type, width, ...extra, points: points.map(([lon, lat]) => ({ lon, lat })) });

function railsFor(ways) {
  const network = buildRoadNetwork(ways, toLocal, () => true);
  const local = ways.map((item) => ({ way: item, points: item.points.map((point) => toLocal(point.lon, point.lat)) }));
  const directionOf = (item) => {
    const [a, b] = item.points;
    const length = Math.hypot(b.lon - a.lon, b.lat - a.lat);
    return { x: (b.lon - a.lon) / length, z: (b.lat - a.lat) / length };
  };
  return findMedianRails(network, local, directionOf);
}

test("a dual carriageway gets one guard rail along the middle of its median", () => {
  // Right-hand traffic: eastbound on the south side (z > 0), westbound on the north side.
  const runs = railsFor([
    way(1, "primary", 7, { oneway: true, lanes: 2 }, [-100, 6], [100, 6]),
    way(2, "primary", 7, { oneway: true, lanes: 2 }, [100, -6], [-100, -6]),
  ]);
  assert.equal(runs.length, 1, "the median is built by one carriageway only");
  const [run] = runs;
  assert.ok(run.lengths.at(-1) > 150);
  for (const point of run.points) assert.ok(Math.abs(point.z) < 0.05, `rail off the median centre at z=${point.z}`);
});

test("ordinary two-way roads and narrow medians get no guard rail", () => {
  assert.equal(railsFor([
    way(1, "primary", 7, {}, [-100, 6], [100, 6]),
    way(2, "primary", 7, {}, [100, -6], [-100, -6]),
  ]).length, 0);
  // Carriageways 7.6 m apart leave a 0.6 m strip: too narrow for a barrier.
  assert.equal(railsFor([
    way(1, "primary", 7, { oneway: true, lanes: 2 }, [-100, 3.8], [100, 3.8]),
    way(2, "primary", 7, { oneway: true, lanes: 2 }, [100, -3.8], [-100, -3.8]),
  ]).length, 0);
});

const box = (x, z, w, d) => ({
  points: [{ x, z }, { x: x + w, z }, { x: x + w, z: z + d }, { x, z: z + d }],
});

test("neighbouring houses share one fence halfway between them and face the street", () => {
  // Street along z = 0 (6 m wide); two 10 × 10 m houses 8 m behind it, 6 m apart.
  const road = { a: { x: -100, z: 0 }, b: { x: 100, z: 0 }, width: 6 };
  const { houses, fences } = buildPlots([box(0, 8, 10, 10), box(16, 8, 10, 10)], {
    roadsNear: () => [road],
  });
  assert.equal(houses.length, 2);
  const shared = fences.filter((fence) => Math.abs(fence.a.x - 13) < 1e-6 && Math.abs(fence.b.x - 13) < 1e-6);
  assert.equal(shared.length, 1, "the border between the plots is fenced once");
  const fronts = fences.filter((fence) => fence.front);
  assert.equal(fronts.length, 2);
  for (const fence of fronts) {
    assert.ok(Math.abs(fence.a.z - 5) < 1e-6 && Math.abs(fence.b.z - 5) < 1e-6, "front fence 2 m behind the kerb");
  }
});

test("attached buildings and large blocks get no garden plots", () => {
  const { houses } = buildPlots([box(0, 8, 10, 10), box(10.5, 8, 10, 10), box(40, 8, 30, 20)]);
  assert.equal(houses.length, 0);
});

test("the driveway gate opens beside the house", () => {
  const fence = { a: { x: -7, z: 5 }, b: { x: 13, z: 5 } };
  const [from, to] = gateInterval(fence, box(0, 8, 10, 10).points);
  assert.ok(Math.abs(to - from - 3.2) < 1e-9);
  // The house spans 7–17 m along the fence; the gate goes into the longer free end (0–7 m).
  assert.ok(to <= 7 - 0.9 && from >= 0.8, `gate at ${from}–${to}`);
});

test("the front door sits in the middle of the longest wall and opens outwards", () => {
  const door = houseDoor(box(0, 8, 12, 8).points);
  assert.ok(Math.abs(door.length - 12) < 1e-9);
  assert.ok(Math.abs(door.x - 6) < 1e-9 && Math.abs(door.z - 8) < 1e-9, `door at ${door.x}, ${door.z}`);
  assert.deepEqual([Math.round(door.out.x), Math.round(door.out.z)], [0, -1], "the street side wall faces z < 8");
  // Outwards whichever way the footprint winds (a trapezoid: one longest wall).
  const trapezoid = [{ x: 0, z: 8 }, { x: 12, z: 8 }, { x: 10, z: 16 }, { x: 2, z: 16 }];
  for (const points of [trapezoid, [...trapezoid].reverse()]) {
    const { out } = houseDoor(points);
    assert.deepEqual([Math.round(out.x) + 0, Math.round(out.z) + 0], [0, -1]);
  }
});

test("the garden path runs from the landing to the driveway edge, never through the house", () => {
  const house = box(0, 8, 10, 10).points;
  const door = houseDoor(house);
  const driveway = { start: { x: -2.6, z: 5 }, end: { x: -2.6, z: 13 }, halfWidth: 1.4 };
  const path = gardenPath(door, driveway, house);
  assert.equal(path.length, 2, "a straight path");
  assert.ok(path.every((point) => Math.abs(point.z - 6.8) < 1e-9), "1.2 m in front of the door");
  assert.ok(Math.abs(path[1].x - (-2.6 + 1.4 - 0.3)) < 1e-9, "ends under the driveway's edge");

  // A door at the back: no path round the house.
  const back = { x: 5, z: 18, out: { x: 0, z: 1 }, along: { x: 1, z: 0 }, length: 10 };
  assert.equal(gardenPath(back, driveway, house), null);
  // A door right beside the driveway needs no path.
  const side = { x: -0.5, z: 9, out: { x: -1, z: 0 }, along: { x: 0, z: 1 }, length: 10 };
  assert.equal(gardenPath(side, driveway, house), null);
});

test("garden zones keep grass off the house, apron and paving and mow the lawn", () => {
  const index = createPlotZoneIndex();
  const plot = [{ x: -7, z: 5 }, { x: 17, z: 5 }, { x: 17, z: 25 }, { x: -7, z: 25 }];
  const driveway = [{ x: -4, z: 5 }, { x: -1.2, z: 5 }, { x: -1.2, z: 13 }, { x: -4, z: 13 }];
  const changed = index.set("0_0", [{ plot, house: box(0, 8, 10, 10).points, apron: 0.6, bare: [driveway] }]);
  assert.deepEqual(changed, { minX: -7, maxX: 17, minZ: 5, maxZ: 25 });
  assert.equal(index.at(5, 12), "bare", "inside the house");
  assert.equal(index.at(5, 7.6), "bare", "on the apron");
  assert.equal(index.at(-2.6, 9), "bare", "on the driveway");
  assert.equal(index.at(5, 22), "lawn");
  assert.equal(index.at(16.6, 22), "edge", "along the fence");
  assert.equal(index.at(30, 22), null, "outside the plot");
  index.set("0_0", null);
  assert.equal(index.at(5, 22), null, "gone with its tile");
});
