import assert from "node:assert/strict";
import test from "node:test";
import { buildRoadNetwork, simplifyPolyline } from "../client/roadNetwork.js";
import { wayWidth } from "../scripts/osm-export.mjs";

// 1 unit of lon/lat = 1 m in these tests.
const toLocal = (lon, lat) => ({ x: lon, z: lat });
const driveable = (type) => !["footway", "path", "cycleway"].includes(type);
const way = (id, type, width, ...points) => ({ id, type, width, points: points.map(([lon, lat]) => ({ lon, lat })) });
const rank = (item) => ({ primary: 6, secondary: 5, residential: 4, service: 3 })[item.type] ?? 0;

/** Main road along x (7 m), residential side road leaving it towards +z (5.5 m). */
function tJunction() {
  return buildRoadNetwork([
    way(1, "secondary", 7, [-80, 0], [0, 0], [80, 0]),
    way(2, "residential", 5.5, [0, 0], [0, 80]),
  ], toLocal, driveable, { rank });
}

test("the carriageway field is the road width away from the centre line", () => {
  const network = tJunction();
  assert.ok(Math.abs(network.distance(-40, 5) - 1.5) < 1e-6);
  assert.ok(network.distance(-40, 0) < 0);
  assert.ok(Math.abs(network.distance(0, 40) + 2.75) < 1e-6);
});

test("a T-junction gets circular kerb returns of the smaller road's radius", () => {
  const network = tJunction();
  const radius = 5;
  // Return centre: one radius beyond both road edges.
  for (const side of [-1, 1]) {
    const cx = side * (2.75 + radius);
    const cz = 3.5 + radius;
    for (const angle of [0.2, 0.6, 1, 1.4]) {
      const x = cx - side * Math.sin(angle) * radius;
      const z = cz - Math.cos(angle) * radius;
      assert.ok(Math.abs(network.distance(x, z)) < 1e-6, `arc point (${x}, ${z}) lies on the kerb line`);
    }
    // The corner itself is paved, the area beyond the arc is not.
    assert.ok(network.distance(side * 3.2, 4) < 0);
    assert.ok(network.distance(side * 6, 7) > 0);
  }
  // The far side of the main road stays straight.
  assert.ok(Math.abs(network.distance(0, -5) - 1.5) < 1e-6);
  // Markings stop inside the junction but not further along the main road.
  assert.ok(network.inJunction(4, 0, { id: 1, type: "secondary" }));
  assert.ok(!network.inJunction(30, 0, { id: 1, type: "secondary" }));
});

test("surface and kerb lines come from one contour and join across tile borders", () => {
  const network = tJunction();
  const left = network.extract({ minX: -40, maxX: 0, minZ: -20, maxZ: 40 }, 0.5);
  const right = network.extract({ minX: 0, maxX: 40, minZ: -20, maxZ: 40 }, 0.5);
  for (const surface of [left, right]) {
    assert.ok(surface.triangles.length > 0);
    for (const edge of surface.edges) {
      for (const point of edge.points) assert.ok(Math.abs(network.distance(point.x, point.z)) < 0.05);
    }
  }
  // No kerb runs across the mouth of the side road.
  const mouth = [...left.edges, ...right.edges].flatMap((edge) => edge.points)
    .filter((point) => Math.abs(point.x) < 2.5 && point.z > 0 && point.z < 6);
  assert.equal(mouth.length, 0);
  // Edge lines reaching the shared border x = 0 end at the same points in both tiles.
  const ends = (surface) => surface.edges.flatMap((edge) => [edge.points[0], edge.points.at(-1)])
    .filter((point) => Math.abs(point.x) < 1e-9)
    .map((point) => point.z.toFixed(9))
    .sort();
  assert.deepEqual(ends(left), ends(right));
  assert.equal(ends(left).length, 1, "the far kerb of the main road crosses the border");
  // The road on the left of every edge: just to the right is outside.
  for (const edge of left.edges) {
    const [a, b] = edge.points;
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    const mx = (a.x + b.x) / 2 + ((b.z - a.z) / length) * 0.2;
    const mz = (a.z + b.z) / 2 - ((b.x - a.x) / length) * 0.2;
    assert.ok(network.distance(mx, mz) > 0);
  }
});

test("the main road's surface runs through the junction", () => {
  const network = tJunction();
  assert.equal(network.sample(0, 2).way.id, 1);
  assert.equal(network.sample(0, 20).way.id, 2);
});

test("close junctions of a dual carriageway merge, the median stays an island", () => {
  const network = buildRoadNetwork([
    way(1, "primary", 7, [-80, -6], [0, -6], [80, -6]),
    way(2, "primary", 7, [80, 6], [0, 6], [-80, 6]),
    way(3, "secondary", 7, [0, -80], [0, -6], [0, 6], [0, 80]),
  ], toLocal, driveable, { rank });
  // Median 5 m wide between the two carriageways, far from the crossing.
  assert.ok(network.distance(-50, 0) > 0);
  assert.ok(network.distance(50, 0) > 0);
  // Between the two crossing points the surface is continuous.
  assert.ok(network.distance(0, 0) < 0);
  const surface = network.extract({ minX: -60, maxX: 60, minZ: -60, maxZ: 60 }, 0.5);
  const points = surface.edges.flatMap((edge) => edge.points);
  for (const side of [-1, 1]) {
    for (const kerb of [-2.5, 2.5]) {
      assert.ok(points.some((point) => Math.sign(point.x) === side && Math.abs(point.x) > 30 && Math.abs(point.z - kerb) < 0.01),
        `median kerb at z = ${kerb} on side ${side}`);
    }
  }
});

test("a way joining another at an angle gets a rounded inner corner", () => {
  const network = buildRoadNetwork([
    way(1, "residential", 6, [-50, 0], [0, 0]),
    way(2, "residential", 6, [0, 0], [0, 50]),
  ], toLocal, driveable, { rank });
  // Inner corner of the L: the sharp corner (−3, 3) is filled by a radius-5 return.
  assert.ok(network.distance(-3.3, 3.3) < 0);
  assert.ok(network.distance(-7, 7) > 0);
});

test("network continuations ease widths between joined roads", () => {
  const ways = [
    way(1, "primary", 8, [-100, 0], [0, 0]),
    way(2, "primary", 6, [0, 0], [50, 0], [100, 0]),
    way(3, "residential", 5.5, [50, 0], [50, 60]),
    way(4, "footway", 1.8, [50, 0], [50, -30]),
  ];
  const network = buildRoadNetwork(ways, toLocal, driveable, { rank });
  assert.equal(network.junctions.length, 1, "footways do not make junctions");
  const next = network.continuation({ lon: 0, lat: 0 }, { x: -1, z: 0 });
  assert.equal(next.way.id, 2);
  const first = network.widthProfile(ways[0], 2);
  const second = network.widthProfile(ways[1], 3);
  assert.equal(first[0], 8);
  assert.equal(first[1], 7);
  assert.equal(second[0], 7);
  assert.equal(second[2], 6);
  // The surface narrows without a step.
  assert.ok(Math.abs(network.distance(0, 3.5)) < 1e-6);
});

test("polylines are simplified without moving their ends", () => {
  const points = [{ x: 0, z: 0 }, { x: 1, z: 0.001 }, { x: 2, z: 0 }, { x: 2, z: 5 }];
  assert.deepEqual(simplifyPolyline(points, 0.01), [points[0], points[2], points[3]]);
});

test("carriageway widths follow lanes and road class", () => {
  assert.equal(wayWidth({ highway: "primary", lanes: "2" }), 8);
  assert.equal(wayWidth({ highway: "residential" }), 5.5);
  assert.equal(wayWidth({ highway: "service", service: "driveway" }), 3);
  assert.equal(wayWidth({ highway: "secondary", width: "9" }), 9);
  assert.ok(wayWidth({ highway: "primary_link" }) < wayWidth({ highway: "primary" }));
  assert.ok(wayWidth({ highway: "tertiary", oneway: "yes" }) < wayWidth({ highway: "tertiary" }));
});
