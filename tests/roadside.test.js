import assert from "node:assert/strict";
import test from "node:test";
import { buildRoadNetwork } from "../client/roadNetwork.js";
import { buildPlots, findMedianRails, gateInterval } from "../client/roadsideDetails.js";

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
