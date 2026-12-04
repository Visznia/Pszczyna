import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { GameWorld } from "../client/world.js";

function createWorld(areas = []) {
  const world = new GameWorld(new THREE.Scene(), {});
  world.mapWays = [];
  world.mapBuildings = [];
  world.geoToLocal = (lon, lat) => ({ x: lon, z: lat });
  world.buildContextAreaGrid(areas);
  return world;
}

test("POI model configuration accepts string and object entries", () => {
  const world = createWorld();
  world.gameConfig = {
    poiModels: {
      "amenity:fountain": "models/props/fountain.glb",
      "tourism:attraction": {
        model: "models/props/attraction.glb",
        scale: [1, 1.2, 1],
        offset: [0, 0.1, 0],
        rotationY: 1.4,
      },
      "amenity:unknown": null,
    },
  };

  assert.deepEqual(world.getPoiModelConfig("amenity:fountain"), {
    model: "models/props/fountain.glb",
  });
  assert.equal(world.getPoiModelConfig("tourism:attraction").scale[1], 1.2);
  assert.equal(world.getPoiModelConfig("amenity:unknown"), null);
});

test("generates trees in residential areas without placing them on roads or buildings", () => {
  const world = createWorld();
  const area = {
    kind: "residential",
    points: [
      { lon: 0, lat: 0 },
      { lon: 80, lat: 0 },
      { lon: 80, lat: 80 },
      { lon: 0, lat: 80 },
      { lon: 0, lat: 0 },
    ],
  };

  const trees = world.generateForestTrees([area], []);

  assert.ok(trees.length > 0);
  assert.ok(trees.every((tree) => tree.x >= 0 && tree.x <= 80 && tree.z >= 0 && tree.z <= 80));
});

test("adds roadside trees beside residential streets without blocking the road", () => {
  const world = createWorld();
  world.mapWays = [{
    id: 8,
    type: "residential",
    width: 4,
    points: [{ lon: 0, lat: 0 }, { lon: 120, lat: 0 }],
  }];

  const trees = world.generateForestTrees([], []);

  assert.ok(trees.length >= 4);
  assert.ok(trees.every((tree) => Math.abs(tree.z) >= 5));
});

test("builds pitched roofs for regular residential footprints", () => {
  const world = createWorld();
  const roof = world.createPitchedRoof([
    { x: 0, z: 0 },
    { x: 12, z: 0 },
    { x: 12, z: 8 },
    { x: 0, z: 8 },
  ], 6, 1.5);

  assert.ok(roof);
  assert.equal(roof.roof.attributes.position.count, 12);
  assert.equal(roof.gables.attributes.position.count, 6);
  assert.ok(roof.roof.index);
  assert.ok(roof.gables.index);
  assert.ok(roof.roof.attributes.position.array.every(Number.isFinite));
});

test("walkways inside and outside open areas render with compatible geometry", () => {
  const world = createWorld([{
    kind: "park",
    points: [
      { lon: 0, lat: 0 },
      { lon: 10, lat: 0 },
      { lon: 10, lat: 10 },
      { lon: 0, lat: 10 },
      { lon: 0, lat: 0 },
    ],
  }]);

  world.addPaths([
    {
      id: 1,
      type: "footway",
      width: 1.8,
      surface: "paving_stones",
      points: [{ lon: 1, lat: 5 }, { lon: 9, lat: 5 }],
    },
    {
      id: 2,
      type: "footway",
      width: 1.8,
      surface: "paving_stones",
      points: [{ lon: 11, lat: 5 }, { lon: 19, lat: 5 }],
    },
  ]);

  const walkwayMeshes = world.scene.children.filter((child) => child.isMesh);
  assert.equal(walkwayMeshes.length, 2);
  // The flat walkway is a ground layer (writes no depth); the raised sidewalk is a real slab.
  assert.deepEqual(
    new Set(walkwayMeshes.map((mesh) => Boolean(mesh.userData.groundLayer) && !mesh.material.depthWrite)),
    new Set([true, false])
  );
  assert.deepEqual(
    new Set(walkwayMeshes.map((mesh) => mesh.geometry.index === null)),
    new Set([true, false])
  );
});

test("fully clipped walkways do not attempt to merge an empty geometry group", () => {
  const world = createWorld([{
    kind: "park",
    points: [
      { lon: -1, lat: -1 },
      { lon: 11, lat: -1 },
      { lon: 11, lat: 1 },
      { lon: -1, lat: 1 },
      { lon: -1, lat: -1 },
    ],
  }]);

  assert.doesNotThrow(() => world.addPaths([
    {
      id: 10,
      type: "residential",
      width: 8,
      points: [{ lon: 0, lat: 0 }, { lon: 10, lat: 0 }],
    },
    {
      id: 11,
      type: "footway",
      width: 1.8,
      points: [{ lon: 0, lat: 0 }, { lon: 10, lat: 0 }],
    },
  ]));
  // The footway is fully clipped; the road itself is part of the carriageway surface.
  assert.equal(world.scene.children.filter((child) => child.isMesh).length, 0);
  world.addRoadSurface(world.roadNetwork.extract({ minX: -10, maxX: 30, minZ: -20, maxZ: 20 }));
  assert.equal(world.scene.children.filter((child) => child.isMesh).length, 1);
});

test("grass tufts are instanced and do not cast real-time shadows", () => {
  const world = createWorld();
  world.driveableRoadGrid = new Map();
  world.driveableRoadGridSize = 64;

  world.addGrass([{
    kind: "grass",
    points: [
      { lon: 0, lat: 0 },
      { lon: 50, lat: 0 },
      { lon: 50, lat: 50 },
      { lon: 0, lat: 50 },
      { lon: 0, lat: 0 },
    ],
  }]);

  const grassMeshes = world.scene.children.filter((child) => child.isInstancedMesh);
  assert.ok(grassMeshes.length > 0);
  assert.ok(grassMeshes.every((mesh) => !mesh.castShadow && mesh.count > 0));
});

test("location labels use the nearby named street and settlement", () => {
  const world = createWorld();
  world.namedAreaPolygons = [];
  world.namedPlacePolygons = [];
  world.namedPlacePoints = [{
    name: "Stara Wieś",
    kind: "neighbourhood",
    ...world.geoToLocal(10, 10),
  }];
  world.addPaths([{
    id: 20,
    type: "residential",
    name: "Testowa",
    width: 6,
    points: [{ lon: 0, lat: 0 }, { lon: 20, lat: 0 }],
  }]);

  assert.deepEqual(world.getLocationInfo(10, 2), {
    speedLimit: 50,
    name: "ul. Testowa",
    context: "Stara Wieś",
  });
});

test("speed limit comes from the tagged maxspeed of the road under the car", () => {
  const world = createWorld();
  world.namedAreaPolygons = [];
  world.namedPlacePolygons = [];
  world.namedPlacePoints = [];
  world.addPaths([
    { id: 30, type: "secondary", maxspeed: 70, width: 8, points: [{ lon: 0, lat: 0 }, { lon: 40, lat: 0 }] },
    { id: 31, type: "service", width: 4, points: [{ lon: 0, lat: 30 }, { lon: 40, lat: 30 }] },
  ]);

  assert.equal(world.getLocationInfo(20, 1).speedLimit, 70);
  assert.equal(world.getLocationInfo(20, 30).speedLimit, null);
  assert.equal(world.getLocationInfo(20, 15).speedLimit, null);
});

test("each house gets exactly one front door", () => {
  const world = createWorld();
  world.physics = { addTrimesh() {} };
  world.facadeTexture = null;
  world.roofTexture = null;
  // Edges of strictly increasing length used to push one door per longer edge.
  world.addBuildings([{
    id: 5,
    kind: "house",
    height: 6,
    points: [
      { lon: 0, lat: 0 }, { lon: 6, lat: 0 }, { lon: 6, lat: 8 }, { lon: -4, lat: 8 }, { lon: 0, lat: 0 },
    ],
  }]);

  const details = world.scene.getObjectByName("buildingDetails");
  const surface = details.geometry.attributes.surface;
  const index = details.geometry.index;
  let doorCorners = 0;
  for (let i = 0; i < index.count; i++) if (surface.getX(index.getX(i)) === 5) doorCorners++;
  // One box door: 6 faces of 2 triangles.
  assert.equal(doorCorners, 36);
});

test("building footprints keep multipolygon courtyards as holes", () => {
  const world = createWorld();
  const shape = world.createShapeWithHoles(
    [{ x: 0, z: 0 }, { x: 20, z: 0 }, { x: 20, z: 20 }, { x: 0, z: 20 }],
    [[{ lon: 5, lat: 5 }, { lon: 15, lat: 5 }, { lon: 15, lat: 15 }, { lon: 5, lat: 15 }, { lon: 5, lat: 5 }]]
  );
  assert.equal(shape.holes.length, 1);
});

function facingOf(angle) {
  // Local +Z (the model's front) after rotating by `angle` around Y.
  return { x: Math.sin(angle), z: Math.cos(angle) };
}

test("benches and bus shelters face the nearest way from either side", () => {
  const world = createWorld();
  world.addPaths([
    { id: 40, type: "footway", width: 2, points: [{ lon: 0, lat: 0 }, { lon: 40, lat: 0 }] },
    { id: 41, type: "residential", width: 6, points: [{ lon: 0, lat: 60 }, { lon: 40, lat: 60 }] },
  ]);

  const north = world.getPropPlacement("amenity:bench", { lon: 10, lat: -3 });
  const south = world.getPropPlacement("amenity:bench", { lon: 10, lat: 3 });
  assert.ok(facingOf(north.angle).z > 0.99, "bench at z=-3 must face +Z towards the path");
  assert.ok(facingOf(south.angle).z < -0.99, "bench at z=+3 must face -Z towards the path");

  const shelter = world.getPropPlacement("bus_stop", { lon: 20, lat: 64 });
  assert.ok(facingOf(shelter.angle).z < -0.99, "shelter opening must face the road");
});

test("props tagged on the way itself are moved beside it", () => {
  const world = createWorld();
  world.addPaths([
    { id: 42, type: "residential", width: 6, points: [{ lon: 0, lat: 0 }, { lon: 40, lat: 0 }] },
  ]);

  const shelter = world.getPropPlacement("bus_stop", { lon: 20, lat: 0 });
  assert.ok(Math.abs(shelter.position.z) >= 3 + 1.4 - 1e-6, `shelter left on the road at z=${shelter.position.z}`);
  const facing = facingOf(shelter.angle);
  assert.ok(facing.z * Math.sign(shelter.position.z) < -0.99, "shelter must still face the road");
});

test("zebra crossing bars run along the road and repeat across it", () => {
  const world = createWorld();
  const ways = [
    { id: 50, type: "residential", width: 6, points: [{ lon: 0, lat: 0 }, { lon: 40, lat: 0 }] },
    { id: 51, type: "footway", width: 2, points: [{ lon: 20, lat: -8 }, { lon: 20, lat: 8 }] },
  ];
  world.addPaths(ways);
  const before = world.scene.children.length;
  world.addRoadMarkings(ways, [{ kind: "crossing", lon: 20, lat: 0 }]);
  const markings = world.scene.children.slice(before).find((child) => child.isMesh);
  const positions = markings.geometry.attributes.position.array;
  const quads = positions.length / 12;
  assert.ok(quads >= 4, `expected several bars, got ${quads}`);
  for (let quad = 0; quad < quads; quad++) {
    const xs = [];
    const zs = [];
    for (let vertex = 0; vertex < 4; vertex++) {
      xs.push(positions[quad * 12 + vertex * 3]);
      zs.push(positions[quad * 12 + vertex * 3 + 2]);
    }
    const alongRoad = Math.max(...xs) - Math.min(...xs);
    const acrossRoad = Math.max(...zs) - Math.min(...zs);
    assert.ok(alongRoad > acrossRoad * 4, `bar ${quad} is ${alongRoad} x ${acrossRoad}`);
  }
});

test("a house plot gets a lawn, an apron, a landing and a path to the driveway", async () => {
  const { buildPlots } = await import("../client/roadsideDetails.js");
  const world = createWorld();
  world.tileRect = { minX: -100, maxX: 100, minZ: -100, maxZ: 100 };
  world.pendingGardenTrees = [];
  world.tilePlotZones = [];
  const building = { id: 9, kind: "house", height: 7 };
  const road = { a: { x: -100, z: 0 }, b: { x: 100, z: 0 }, width: 6 };
  const footprint = { points: [{ x: 0, z: 8 }, { x: 10, z: 8 }, { x: 10, z: 16 }, { x: 0, z: 16 }], building };
  world.tilePlotHouses = buildPlots([footprint], { roadsNear: () => [road] }).houses;
  world.addGardens();

  assert.ok(world.scene.getObjectByName("gardenLawns"), "a mown lawn over the plot");
  assert.ok(world.scene.getObjectByName("driveways"));
  const paving = world.scene.getObjectByName("gardenPaving");
  assert.ok(paving, "the landing (flush on flat ground) and the path are paved");
  assert.equal(world.tilePlotZones.length, 1);
  const [zone] = world.tilePlotZones;
  assert.ok(zone.bare.length >= 3, "driveway, landing and path keep grass off");
  // The door wall is the first (street) wall, so the landing lies in front of it.
  assert.ok(zone.bare.some((quad) => quad.every((point) => point.z <= 8 + 1e-6 && point.z >= 6.8 - 1e-6)));
});
