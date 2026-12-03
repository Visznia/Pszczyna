import assert from "node:assert/strict";
import test from "node:test";
import { buildRoadNetwork, junctionShape, polygonArea } from "../client/roadNetwork.js";
import { wayWidth } from "../scripts/osm-export.mjs";

// 1 unit of lon/lat = 1 m in these tests.
const toLocal = (lon, lat) => ({ x: lon, z: lat });
const driveable = (type) => !["footway", "path", "cycleway"].includes(type);
const way = (id, type, width, ...points) => ({ id, type, width, points: points.map(([lon, lat]) => ({ lon, lat })) });

test("a T-junction gets one surface with two rounded kerb corners", () => {
  const shape = junctionShape({ x: 0, z: 0 }, [
    { dir: { x: 1, z: 0 }, halfWidth: 3.5, length: 50, radius: 9 },
    { dir: { x: -1, z: 0 }, halfWidth: 3.5, length: 50, radius: 9 },
    { dir: { x: 0, z: 1 }, halfWidth: 2.75, length: 50, radius: 5 },
  ]);
  const curbs = shape.corners.filter((corner) => corner.curb && !corner.straight);
  assert.equal(curbs.length, 2);
  // The straight side of the T keeps a kerb along the main road.
  const straight = shape.corners.filter((corner) => corner.straight);
  assert.equal(straight.length, 1);
  assert.ok(straight[0].curb.every((point) => Math.abs(Math.abs(point.z) - 3.57) < 1e-6));
  for (const corner of curbs) {
    assert.equal(corner.radius, 5);
    // The arc runs from the edge of one road to the edge of the other.
    const ends = [corner.points[0], corner.points.at(-1)];
    const onMain = ends.filter((point) => Math.abs(Math.abs(point.z) - 3.5) < 1e-6);
    const onSide = ends.filter((point) => Math.abs(Math.abs(point.x) - 2.75) < 1e-6);
    assert.equal(onMain.length, 1, "arc touches the main road edge");
    assert.equal(onSide.length, 1, "arc touches the side road edge");
  }
  // Main road arms reach past the side road plus the corner radius.
  const mainSetback = shape.setback[shape.arms.findIndex((arm) => arm.dir.x === 1)];
  assert.ok(Math.abs(mainSetback - (2.75 + 5)) < 1e-6);
  const area = polygonArea(shape.outline);
  assert.ok(area > 2 * 7.75 * 7 && area < 2 * 7.75 * 7 + 2 * 7.75 * 12, `area ${area}`);
});

test("network finds junctions, continuations and eases widths between joined roads", () => {
  const ways = [
    way(1, "primary", 8, [-100, 0], [0, 0]),
    way(2, "primary", 6, [0, 0], [100, 0]),
    way(3, "residential", 5.5, [50, 0], [50, 60]),
    way(4, "footway", 1.8, [50, 0], [50, -30]),
  ];
  // Way 2 must pass through the side road's node for a junction there.
  ways[1].points.splice(1, 0, { lon: 50, lat: 0 });
  const network = buildRoadNetwork(ways, toLocal, driveable);
  assert.equal(network.junctions.length, 1, "footways do not make junctions");
  const [junction] = network.junctions;
  assert.equal(junction.x, 50);
  assert.equal(junction.top.id, 2);
  assert.ok(network.junctionAt(50, 2));
  assert.ok(!network.junctionAt(50, 30));

  // The plain join of ways 1 and 2 is continuous and the widths meet in the middle.
  const next = network.continuation({ lon: 0, lat: 0 }, { x: -1, z: 0 });
  assert.equal(next.way.id, 2);
  const first = network.widthProfile(ways[0], 2);
  const second = network.widthProfile(ways[1], 3);
  assert.equal(first[0], 8);
  assert.equal(first[1], 7);
  assert.equal(second[0], 7);
  assert.equal(second[2], 6);
});

test("carriageway widths follow lanes and road class", () => {
  assert.equal(wayWidth({ highway: "primary", lanes: "2" }), 8);
  assert.equal(wayWidth({ highway: "residential" }), 5.5);
  assert.equal(wayWidth({ highway: "service", service: "driveway" }), 3);
  assert.equal(wayWidth({ highway: "secondary", width: "9" }), 9);
  assert.ok(wayWidth({ highway: "primary_link" }) < wayWidth({ highway: "primary" }));
  assert.ok(wayWidth({ highway: "tertiary", oneway: "yes" }) < wayWidth({ highway: "tertiary" }));
});
