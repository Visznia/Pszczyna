import assert from "node:assert/strict";
import test from "node:test";
import {
  DRIVE_CLASSES, PathFollower, buildNetwork, canTravel, createAreaIndex, exitsAt, onewayOf, pickExit, speedLimit,
} from "../client/lifeNetwork.js";
import { createHumanGeometry } from "../client/humans.js";

// Lon/lat in these tests are plain metres: x = lon, z = lat.
const toLocal = (lon, lat) => ({ x: lon, z: lat });
const way = (id, type, coords, extra = {}) => ({ id, type, points: coords.map(([lon, lat]) => ({ lon, lat })), ...extra });
const driveable = (w) => (DRIVE_CLASSES[w.type] ? { ...DRIVE_CLASSES[w.type], width: 6 } : null);

test("ways are split into edges at shared nodes", () => {
  // A street running through a junction with a side street.
  const network = buildNetwork([
    way(1, "residential", [[0, 0], [50, 0], [100, 0]]),
    way(2, "residential", [[50, 0], [50, 60]]),
    way(3, "footway", [[0, 10], [100, 10]]),
  ], toLocal, driveable);
  assert.equal(network.edges.length, 3);
  const junction = network.nodes.find((node) => node.x === 50 && node.z === 0);
  assert.equal(junction.links.length, 3);
  assert.deepEqual(network.edges.map((edge) => Math.round(edge.length)).sort((a, b) => a - b), [50, 50, 60]);
  assert.ok(network.near(50, 0, 5).length >= 3);
});

test("one-way streets are travelled only along their direction", () => {
  assert.equal(onewayOf({ oneway: true }), 1);
  assert.equal(onewayOf({ oneway: "-1" }), -1);
  assert.equal(onewayOf({ type: "residential" }), 0);
  const network = buildNetwork([
    way(1, "residential", [[0, 0], [50, 0]]),
    way(2, "residential", [[50, 0], [100, 0]], { oneway: true }),
    way(3, "residential", [[50, 60], [50, 0]], { oneway: true }),
  ], toLocal, driveable);
  const first = network.edges.find((edge) => edge.way.id === 1);
  const exits = exitsAt(first, true);
  // Straight on into the one-way street; not up the side street against its direction.
  assert.deepEqual(exits.map((exit) => exit.edge.way.id), [2]);
  assert.ok(exits[0].angle < 0.01);
  const oneway = network.edges.find((edge) => edge.way.id === 2);
  assert.equal(canTravel(oneway, true), true);
  assert.equal(canTravel(oneway, false), false);
});

test("dead ends allow a U-turn", () => {
  const network = buildNetwork([way(1, "residential", [[0, 0], [40, 0]])], toLocal, driveable);
  const exits = exitsAt(network.edges[0], true);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].forward, false);
  assert.ok(Math.abs(exits[0].angle - Math.PI) < 1e-6);
});

test("speed limits come from maxspeed or the road class", () => {
  assert.equal(Math.round(speedLimit({ maxspeed: 50, type: "primary" }) * 3.6), 50);
  assert.equal(Math.round(speedLimit({ maxspeed: "PL:zone30" }) * 3.6), 30);
  assert.equal(Math.round(speedLimit({ type: "residential" }) * 3.6), DRIVE_CLASSES.residential.speed);
});

test("weighted exits prefer heavier choices", () => {
  const exits = [{ id: "a" }, { id: "b" }];
  const weight = (exit) => (exit.id === "a" ? 1 : 3);
  assert.equal(pickExit(exits, () => 0.1, weight).id, "a");
  assert.equal(pickExit(exits, () => 0.5, weight).id, "b");
});

test("a path follower keeps to its lane and rounds the corner", () => {
  const network = buildNetwork([
    way(1, "residential", [[0, 0], [50, 0]]),
    way(2, "residential", [[50, 0], [50, 50]]),
  ], toLocal, driveable);
  const [east, north] = network.edges;
  const follower = new PathFollower({
    offsetFor: () => 1.5,
    chooseNext: (edge, forward) => exitsAt(edge, forward).find((exit) => exit.edge !== edge) ?? null,
    cornerRadius: 6,
  }).place(east, true, 10);
  // Driving east (+x), the right-hand side is +z.
  assert.ok(Math.abs(follower.z - 1.5) < 1e-6);
  assert.ok(Math.abs(follower.dx - 1) < 1e-6);
  let previous = { x: follower.x, z: follower.z };
  let maxJump = 0;
  for (let step = 0; step < 200 && follower.alive; step++) {
    follower.advance(0.5);
    maxJump = Math.max(maxJump, Math.hypot(follower.x - previous.x, follower.z - previous.z));
    previous = { x: follower.x, z: follower.z };
    if (follower.edge === north && !follower.curve && follower.s > 20) break;
  }
  // No jumps at the junction, and now on the north street's right-hand side (driving +z: -x).
  assert.ok(maxJump < 0.6, `jump ${maxJump}`);
  assert.equal(follower.edge, north);
  assert.ok(Math.abs(follower.x - 48.5) < 1e-6, `x ${follower.x}`);
  // The next node (end of the north street) is a dead end with a U-turn, so it keeps going.
  assert.equal(follower.alive, true);
});

test("a follower with nowhere to go stops at the end", () => {
  const network = buildNetwork([way(1, "residential", [[0, 0], [20, 0]], { oneway: true })], toLocal, driveable);
  const follower = new PathFollower({ chooseNext: (edge, forward) => exitsAt(edge, forward)[0] ?? null })
    .place(network.edges[0], true, 5);
  assert.equal(follower.advance(30), false);
  assert.ok(Math.abs(follower.x - 20) < 1e-6);
});

test("area index honours holes (islands in ponds)", () => {
  const square = (size, offset = 0) => [[offset, offset], [offset + size, offset], [offset + size, offset + size], [offset, offset + size], [offset, offset]]
    .map(([lon, lat]) => ({ lon, lat }));
  const index = createAreaIndex([{ kind: "water", points: square(100), holes: [square(20, 40)] }], new Set(["water"]), toLocal);
  assert.equal(index.contains(10, 10), true);
  assert.equal(index.contains(50, 50), false);
  assert.equal(index.contains(150, 50), false);
});

test("people are about 1.75 m tall, facing -Z, with limbs tagged for the walk", () => {
  const geometry = createHumanGeometry();
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  assert.ok(box.min.y >= -0.01 && box.max.y > 1.7 && box.max.y < 1.85, `height ${box.max.y}`);
  // Shoes and nose point forward (-Z).
  assert.ok(-box.min.z > box.max.z);
  const limbs = new Set(geometry.attributes.aLimb.array);
  for (const limb of [0, 1, 2, 3, 4]) assert.ok(limbs.has(limb));
});
