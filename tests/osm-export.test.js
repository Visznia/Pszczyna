import assert from "node:assert/strict";
import test from "node:test";
import {
  areaKind,
  buildWorldData,
  mergeOsmDocuments,
  parseMaxspeed,
  parseOsmXml,
  serializeWorldData,
} from "../scripts/osm-export.mjs";

const node = (id, lat, lon, tags = "") => `<node id="${id}" version="1" lat="${lat}" lon="${lon}">${tags}</node>`;
const tag = (k, v) => `<tag k="${k}" v="${v}"/>`;
const nd = (...refs) => refs.map((ref) => `<nd ref="${ref}"/>`).join("");
const osm = (body, bounds = '<bounds minlat="50" minlon="19" maxlat="50.01" maxlon="19.01"/>') =>
  parseOsmXml(`<?xml version="1.0"?><osm version="0.6">${bounds}${body}</osm>`);

function square(firstId, lat, lon, size) {
  return [
    node(firstId, lat, lon),
    node(firstId + 1, lat, lon + size),
    node(firstId + 2, lat + size, lon + size),
    node(firstId + 3, lat + size, lon),
  ].join("");
}

test("merges several OSM files, de-duplicating by id and unioning bounds", () => {
  const a = osm(
    node(1, 50.001, 19.001) + node(2, 50.002, 19.002) +
    `<way id="10" version="1">${nd(1, 2)}${tag("highway", "residential")}</way>`
  );
  const b = osm(
    node(2, 50.002, 19.002) + node(3, 50.02, 19.02) +
    `<way id="10" version="2">${nd(1, 2, 3)}${tag("highway", "residential")}${tag("maxspeed", "40")}</way>`,
    '<bounds minlat="50.01" minlon="19.01" maxlat="50.03" maxlon="19.03"/>'
  );
  const merged = mergeOsmDocuments([a, b]);

  assert.equal(merged.nodes.size, 3);
  assert.equal(merged.ways.size, 1);
  assert.deepEqual(merged.ways.get(10).refs, [1, 2, 3]);
  assert.equal(merged.bounds.maxlat, 50.03);
  assert.equal(merged.bounds.minlon, 19);

  const world = buildWorldData(merged);
  assert.equal(world.ways.length, 1);
  assert.equal(world.ways[0].maxspeed, 40);
});

test("multipolygon inner rings become holes of buildings", () => {
  const data = buildWorldData(mergeOsmDocuments([osm(
    square(1, 50.001, 19.001, 0.002) + square(11, 50.0015, 19.0015, 0.0005) +
    `<way id="100" version="1">${nd(1, 2, 3, 4, 1)}</way>` +
    `<way id="101" version="1">${nd(11, 12, 13, 14, 11)}</way>` +
    `<relation id="500" version="1">
      <member type="way" ref="100" role="outer"/><member type="way" ref="101" role="inner"/>
      ${tag("type", "multipolygon")}${tag("building", "apartments")}
    </relation>`
  )]));

  assert.equal(data.buildings.length, 1);
  assert.equal(data.buildings[0].holes.length, 1);
  assert.equal(data.buildings[0].holes[0].length, 5);
});

test("culverts and abandoned railways are not rendered, power lines keep their supports", () => {
  const data = buildWorldData(mergeOsmDocuments([osm(
    node(1, 50.001, 19.001, tag("power", "tower")) +
    node(2, 50.002, 19.001) +
    node(3, 50.003, 19.001, tag("power", "tower")) +
    `<way id="1" version="1">${nd(1, 2)}${tag("waterway", "stream")}${tag("tunnel", "culvert")}</way>` +
    `<way id="2" version="1">${nd(1, 2)}${tag("waterway", "stream")}</way>` +
    `<way id="3" version="1">${nd(1, 3)}${tag("railway", "abandoned")}</way>` +
    `<way id="4" version="1">${nd(1, 3)}${tag("railway", "rail")}</way>` +
    `<way id="5" version="1">${nd(1, 2, 3)}${tag("power", "line")}${tag("voltage", "110000")}</way>`
  )]));

  assert.equal(data.waterways.length, 1);
  assert.equal(data.railways.length, 1);
  assert.equal(data.powerLines.length, 1);
  assert.deepEqual(data.powerLines[0].supports, [0, 2]);
  assert.equal(data.powerLines[0].voltage, 110000);
});

test("tree rows are expanded into individual trees", () => {
  const data = buildWorldData(mergeOsmDocuments([osm(
    node(1, 50.001, 19.001) + node(2, 50.001, 19.0015) +
    `<way id="1" version="1">${nd(1, 2)}${tag("natural", "tree_row")}</way>`
  )]));
  // ~36 m long row, one tree every ~7 m.
  assert.ok(data.trees.length >= 5 && data.trees.length <= 7, `got ${data.trees.length}`);
});

test("agricultural and other previously ignored land uses get an area kind", () => {
  assert.equal(areaKind({ landuse: "farmland" }), "farmland");
  assert.equal(areaKind({ landuse: "orchard" }), "orchard");
  assert.equal(areaKind({ landuse: "allotments" }), "allotments");
  assert.equal(areaKind({ landuse: "village_green" }), "grass");
  assert.equal(areaKind({ highway: "pedestrian", area: "yes" }), "plaza");
  assert.equal(areaKind({ building: "yes" }), null);
});

test("maxspeed parsing handles numbers, units and Polish zone codes", () => {
  assert.equal(parseMaxspeed("50"), 50);
  assert.equal(parseMaxspeed("30 mph"), 48);
  assert.equal(parseMaxspeed("PL:urban"), 50);
  assert.equal(parseMaxspeed("PL:zone30"), 30);
  assert.equal(parseMaxspeed("signals"), null);
  assert.equal(parseMaxspeed(undefined), null);
});

test("shops inside a building are attached to it instead of becoming a separate POI", () => {
  const data = buildWorldData(mergeOsmDocuments([osm(
    square(1, 50.001, 19.001, 0.001) +
    node(9, 50.0015, 19.0015, tag("shop", "bakery") + tag("name", "Piekarnia")) +
    `<way id="1" version="1">${nd(1, 2, 3, 4, 1)}${tag("building", "yes")}</way>`
  )]));

  assert.equal(data.buildings[0].shop, "bakery");
  assert.equal(data.buildings[0].name, "Piekarnia");
  assert.equal(data.pois.length, 0);
  assert.equal("minX" in data.buildings[0], false, "internal bounding boxes must not leak into the export");
});

test("serialised output is compact and rounds coordinates", () => {
  const json = serializeWorldData({ points: [{ lon: 19.123456789123, lat: 50.987654321987 }] });
  assert.equal(json, '{"points":[{"lon":19.1234568,"lat":50.9876543}]}');
});

test("traffic controls face traffic heading towards the nearer junction", async () => {
  const { trafficControlApproaches } = await import("../scripts/osm-export.mjs");
  // Minor road 1-2-3 meets main road 4-3-5 at node 3; the stop sign (node 2) is 10 m before it.
  const nodes = new Map([
    [1, { id: 1, lon: 0, lat: 0, tags: {} }],
    [2, { id: 2, lon: 0, lat: 0.0004, tags: { highway: "stop" } }],
    [3, { id: 3, lon: 0, lat: 0.0005, tags: {} }],
    [4, { id: 4, lon: -0.001, lat: 0.0005, tags: {} }],
    [5, { id: 5, lon: 0.001, lat: 0.0005, tags: {} }],
  ]);
  const minor = { id: 10, refs: [1, 2, 3], tags: { highway: "residential" } };
  const main = { id: 11, refs: [4, 3, 5], tags: { highway: "primary" } };
  const waysByNode = new Map();
  for (const way of [minor, main]) {
    way.refs.forEach((ref, index) => {
      if (!waysByNode.has(ref)) waysByNode.set(ref, []);
      waysByNode.get(ref).push({ way, index });
    });
  }
  const geoToLocal = (lon, lat) => ({ x: lon * 111320, z: -lat * 111320 });
  const [approach] = trafficControlApproaches(nodes.get(2), "stop", waysByNode, nodes, geoToLocal);
  // Travelling north (towards the junction) is -Z.
  assert.ok(approach.dz < -0.99);
  assert.equal(approach.back, 0);

  // A stop mapped on the junction node itself applies to the minor road, set back from the main one.
  const atJunction = trafficControlApproaches(
    { id: 3, tags: { highway: "stop" } }, "stop", waysByNode, nodes, geoToLocal
  );
  assert.equal(atJunction.length, 1);
  assert.ok(atJunction[0].dz < -0.99);
  assert.ok(atJunction[0].back > 3);
});
