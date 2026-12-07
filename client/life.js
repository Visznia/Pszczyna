import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import {
  DRIVE_CLASSES, WALK_CLASSES, PathFollower, buildNetwork, canTravel, createAreaIndex, createRandom, exitsAt, hash01,
  insidePolygon, pickExit, sampleEdge, sampleTravel, speedLimit,
} from "./lifeNetwork.js";
import { createCarFleet, randomPaint } from "./vehicles.js";
import { createCrowdMesh, randomLook } from "./humans.js";
import { createWaterIndex } from "./wildlife.js";
import { tunable } from "./tuning.js";

/**
 * The town's inhabitants around the player: traffic on the OSM roads, cars parked along
 * residential streets and in car parks, and people walking on footways and pavements. All
 * of it lives on the main thread around the focus (the car, the walker or the free camera),
 * spawns out of sight and disappears when far away.
 */

// Surfaces are laid a little above the terrain (see ROAD_SURFACE_Y and KERB_HEIGHT in world.js).
const ROAD_Y = 0.13;
const WALK_Y = 0.19;
/** Where segment a→b crosses segment c→d, as a fraction of a→b, or null. */
function segmentHit(a, b, c, d) {
  const rx = b.x - a.x; const rz = b.z - a.z;
  const sx = d.x - c.x; const sz = d.z - c.z;
  const denominator = rx * sz - rz * sx;
  if (Math.abs(denominator) < 1e-9) return null;
  const t = ((c.x - a.x) * sz - (c.z - a.z) * sx) / denominator;
  const u = ((c.x - a.x) * rz - (c.z - a.z) * rx) / denominator;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : null;
}

// Rapier groups (see car.js): kinematic NPC cars and parked cars are walls for the player.
const WALL_QUERY_GROUPS = (0x0004 << 16) | 0x0002;

/** game.json "life": traffic, parked cars and pedestrians (distances in m, speeds in m/s). */
const LIFE = tunable("life", {
  seed: 0x5eed,
  /** Collision box of NPC and parked cars (half extents). */
  carHalfLength: 2.3,
  carHalfWidth: 0.96,
  /** Land use whose streets get parked cars. */
  urbanAreaKinds: new Set(["residential", "retail", "commercial"]),
  /** Night base, the day plateau (start/end ramps in hours) and rush-hour bumps. */
  trafficByHour: {
    night: 0.12, day: 0.6, dayStart: [5, 7.5], dayEnd: [20.5, 23.5],
    peaks: [{ hour: 7.5, width: 1.2, amount: 0.35 }, { hour: 16, width: 1.6, amount: 0.4 }],
  },
  pedestriansByHour: { night: 0.06, dayStart: [6, 9], dayEnd: [19, 22.5] },
  traffic: {
    maxCars: 34,
    fleetCapacity: 420,
    candidateRadius: 460,
    candidateRefreshSeconds: 2,
    candidateRefreshDistance: 60,
    minEdgeLength: 8,
    minWidth: 3.2,
    defaultWidth: 6,
    spawnMinDistance: 140,
    spawnMaxDistance: 440,
    /** Within this distance cars never appear in view. */
    spawnHiddenWithin: 300,
    minSpacing: 22,
    despawnDistance: 540,
    surplusDistance: 200,
    /** Cars closer than this get a kinematic Rapier body. */
    bodyDistance: 160,
    cornerRadius: 7,
    maxLaneWidth: 3.5,
    rightLaneShare: 0.75,
    temperMin: 0.88,
    temperRange: 0.22,
    startSpeedFactor: 0.7,
    bendLookAhead: 18,
    bendSpeed: 5,
    uTurnSpeed: 2.5,
    turnSpeed: 4.5,
    junctionDeceleration: 2.2,
    yieldDistance: 24,
    yieldDeceleration: 3,
    maxWaitBeforeIgnoring: 4,
    deadlockSeconds: 6,
    lookAhead: 45,
    followTime: 1.1,
    stopGap: 2.5,
    followDeceleration: 4,
    acceleration: 2.2,
    braking: 3.5,
    hardBraking: 6,
  },
  parked: {
    /** Street types with cars along them and the share of spots taken. */
    occupancy: { living_street: 0.5, residential: 0.34, unclassified: 0.14, tertiary: 0.14 },
    minStreetLength: 20,
    streetEndMargin: 9,
    streetSpacing: 6.2,
    kerbOffset: 0.55,
    lotRowSpacing: 5.6,
    lotColumnSpacing: 2.6,
    lotOccupancyMin: 0.5,
    lotOccupancyRange: 0.35,
    radius: 260,
    newSourcesPerSecond: 12,
    /** Narrower streets get no parked cars; below twoSidesMinWidth only one side has them. */
    minStreetWidth: 4.5,
    twoSidesMinWidth: 7,
    /** Land use a parked car never stands in (a car on a verge of `grass` is fine). */
    forbiddenAreaKinds: new Set([
      "park", "forest", "water", "wetland", "farmland", "cemetery", "playground", "flowerbed", "plaza", "orchard",
      "allotments", "recreation",
    ]),
    /** Kept free on both sides of a footway crossing the street (m). */
    crossingClearance: 6,
  },
  pedestrians: {
    maxPeople: 150,
    crowdCapacity: 260,
    candidateRadius: 230,
    minEdgeLength: 3,
    footwayWidth: 1.5,
    sidewalkWidth: 6,
    sidewalkOffset: 1.45,
    spawnMinDistance: 35,
    spawnMaxDistance: 230,
    spawnHiddenWithin: 90,
    despawnDistance: 270,
    surplusDistance: 70,
    cornerRadius: 1.6,
    paceMin: 1.05,
    paceRange: 0.5,
    /** Chance per second that someone stops, and for how long (s). */
    pauseChance: 0.012,
    pauseMin: 2,
    pauseRange: 7,
    dodgeSpeed: 4.5,
    /** Share of people out in bad weather. */
    weather: { rain: 0.35, fog: 0.7 },
    /**
     * Where people walk. Land use counting as "town" (also parks, cemeteries …): streets
     * without an OSM footway get walkers beside them only where town land lies within
     * `townReach` m of that side; paths away from town get `remoteWeight` of their usual share.
     */
    townAreaKinds: new Set([
      "residential", "retail", "commercial", "education", "religious", "park", "recreation", "cemetery",
      "plaza", "playground", "allotments", "parking",
    ]),
    townReach: [6, 14, 25],
    remoteWeight: { path: 0.2, footway: 0.3, cycleway: 0.1, track: 0, bridleway: 0, steps: 1, pedestrian: 1, platform: 1, living_street: 1 },
    /** A street side is left to an OSM footway running alongside it within this distance (m). */
    parallelFootway: 7,
    /** Seconds between checks that someone beside a street has not walked into a wall. */
    wallCheckSeconds: 0.5,
    /**
     * At most one person per this much walkable length (m × class weight) around the focus, so a
     * suburb of houses has a few walkers and the old town is busy (up to maxPeople).
     */
    weightedMetresPerPerson: 110,
  },
});

/** How busy the streets are at an hour of the day (0–1): night quiet, rush hours busiest. */
export function trafficAtHour(hours) {
  const curve = LIFE.trafficByHour;
  const bump = (centre, width) => Math.exp(-(((hours - centre) / width) ** 2));
  const day = THREE.MathUtils.smoothstep(hours, ...curve.dayStart) * (1 - THREE.MathUtils.smoothstep(hours, ...curve.dayEnd));
  let level = curve.night + day * curve.day;
  for (const peak of curve.peaks) level += bump(peak.hour, peak.width) * peak.amount;
  return Math.min(1, level);
}

/** How many people are out (0–1): few at night, most around midday and the afternoon. */
export function pedestriansAtHour(hours) {
  const curve = LIFE.pedestriansByHour;
  const day = THREE.MathUtils.smoothstep(hours, ...curve.dayStart) * (1 - THREE.MathUtils.smoothstep(hours, ...curve.dayEnd));
  return curve.night + day * (1 - curve.night);
}

export async function createLife({ scene, world, physics, camera }) {
  const toLocal = (lon, lat) => world.geoToLocal(lon, lat);
  const random = createRandom(LIFE.seed);
  // Read after applyGameConfig (createLife runs after it).
  const T = LIFE.traffic;
  const P = LIFE.pedestrians;
  const K = LIFE.parked;
  const CAR_HALF_LENGTH = LIFE.carHalfLength;
  const CAR_HALF_WIDTH = LIFE.carHalfWidth;

  // --- networks -----------------------------------------------------------------------------
  const roads = buildNetwork(world.mapWays ?? [], toLocal, (way) => {
    const drive = DRIVE_CLASSES[way.type];
    if (!drive || way.tunnel || way.area) return null;
    return {
      ...drive,
      speed: speedLimit(way),
      width: Math.max(T.minWidth, way.width ?? T.defaultWidth),
      lanes: Number(way.lanes) || 0,
      bridge: Boolean(way.bridge),
    };
  });
  const walks = buildNetwork(world.mapWays ?? [], toLocal, (way) => {
    const walk = WALK_CLASSES[way.type];
    if (!walk || way.tunnel || way.area) return null;
    return { ...walk, width: way.width ?? (walk.sidewalk ? P.sidewalkWidth : P.footwayWidth), bridge: Boolean(way.bridge) };
  });
  // Walking ignores one-way streets.
  for (const edge of walks.edges) edge.oneway = 0;

  // Built-up land: streets there have cars parked along them.
  const urban = createAreaIndex(world.mapAreas, LIFE.urbanAreaKinds, toLocal);
  const town = createAreaIndex(world.mapAreas, P.townAreaKinds, toLocal);
  const noParking = createAreaIndex(world.mapAreas, K.forbiddenAreaKinds, toLocal);
  const water = createWaterIndex(world);

  // Where people may walk: per edge a weight factor and, for streets without an OSM footway,
  // which sides (bit 1: right of the edge's own direction, bit 2: left) have walkers.
  const scratchPose = {};
  const sideBit = (side) => (side > 0 ? 1 : 2);
  const footwayAlong = (x, z, dx, dz) => walks.near(x, z, P.parallelFootway + 2).some((other) => {
    if (other.props.sidewalk || other.way.type === "steps") return false;
    let best = Infinity; let bestIndex = 0;
    for (let i = 0; i < other.points.length - 1; i++) {
      const a = other.points[i]; const b = other.points[i + 1];
      const ex = b.x - a.x; const ez = b.z - a.z;
      const t = Math.max(0, Math.min(1, ((x - a.x) * ex + (z - a.z) * ez) / (ex * ex + ez * ez || 1)));
      const d = Math.hypot(a.x + ex * t - x, a.z + ez * t - z);
      if (d < best) { best = d; bestIndex = i; }
    }
    if (best > P.parallelFootway) return false;
    const a = other.points[bestIndex]; const b = other.points[bestIndex + 1];
    const length = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    return Math.abs(((b.x - a.x) * dx + (b.z - a.z) * dz) / length) > 0.8;
  });
  for (const edge of walks.edges) {
    const samples = [];
    for (let along = Math.min(4, edge.length / 2); along < edge.length; along += 12) samples.push(sampleEdge(edge, along, {}));
    if (!samples.length) samples.push(sampleEdge(edge, edge.length / 2, {}));
    if (edge.props.sidewalk) {
      let sides = 0;
      for (const side of [1, -1]) {
        const offset = edge.props.width / 2 + P.sidewalkOffset;
        let inTown = 0; let wet = false; let footway = 0;
        for (const pose of samples) {
          const x = pose.x - pose.dz * offset * side; const z = pose.z + pose.dx * offset * side;
          if (water.contains(x, z)) wet = true;
          if (P.townReach.some((reach) => town.contains(pose.x - pose.dz * (offset + reach) * side, pose.z + pose.dx * (offset + reach) * side))) inTown++;
          if (footwayAlong(x, z, pose.dx, pose.dz)) footway++;
        }
        if (!wet && !edge.props.bridge && inTown * 2 >= samples.length && footway * 2 < samples.length) sides |= sideBit(side);
      }
      edge.walkSides = sides;
      edge.walkFactor = sides ? 1 : 0;
    } else {
      const inTown = samples.some((pose) => town.contains(pose.x, pose.z) ||
        P.townReach.some((reach) => town.contains(pose.x - pose.dz * reach, pose.z + pose.dx * reach) || town.contains(pose.x + pose.dz * reach, pose.z - pose.dx * reach)));
      edge.walkFactor = inTown ? 1 : (P.remoteWeight[edge.way.type] ?? 0.2);
    }
  }

  const surfaceAt = (x, z, nearY, bridge) => {
    if (nearY === null) nearY = world.heightAt(x, z) + (bridge ? 30 : 0);
    return world.surfaceHeight(x, z, nearY, 0.6);
  };

  // --- shared state -------------------------------------------------------------------------
  const fleet = await createCarFleet(T.fleetCapacity);
  scene.add(fleet.mesh);
  const crowd = createCrowdMesh(P.crowdCapacity);
  scene.add(crowd.mesh);

  const state = {
    trafficDensity: 1,
    pedestrianDensity: 1,
    parkedDensity: 1,
    enabled: true,
  };
  const frustum = new THREE.Frustum();
  const projection = new THREE.Matrix4();
  const sphere = new THREE.Sphere();
  const inView = (x, y, z, radius) => {
    sphere.center.set(x, y, z);
    sphere.radius = radius;
    return frustum.intersectsSphere(sphere);
  };

  // --- traffic ------------------------------------------------------------------------------
  const cars = [];
  let nextCarId = 1;

  function laneOffset(edge, forward, lane) {
    const { width } = edge.props;
    if (edge.oneway) {
      const lanes = Math.max(1, edge.props.lanes || (width > 7 ? 2 : 1));
      const laneWidth = Math.min(T.maxLaneWidth, width / lanes);
      const index = Math.min(lane, lanes - 1);
      // Counted from the right: lane 0 is the rightmost.
      return width / 2 - laneWidth * (index + 0.5);
    }
    const perSide = Math.max(1, Math.floor((edge.props.lanes || 2) / 2));
    const laneWidth = Math.min(3.4, width / (perSide * 2));
    return laneWidth * (perSide - Math.min(lane, perSide - 1) - 0.5);
  }

  function carExitWeight(exit) {
    const straight = (1 + Math.cos(exit.angle)) / 2;
    const uTurn = exit.angle > 2.8 ? 0.02 : 1;
    return exit.edge.props.weight * (0.2 + straight * straight * 1.6) * uTurn;
  }

  function createCarAgent(edge, forward, s) {
    const agent = {
      id: nextCarId++,
      paint: randomPaint(random),
      lane: random() < T.rightLaneShare ? 0 : 1,
      temper: T.temperMin + random() * T.temperRange,
      speed: 0,
      y: null,
      yaw: 0,
      pitch: 0,
      brake: 0,
      waited: 0,
      body: null,
    };
    agent.follower = new PathFollower({
      cornerRadius: T.cornerRadius,
      offsetFor: (e, f) => laneOffset(e, f, agent.lane),
      chooseNext: (e, f) => pickExit(exitsAt(e, f), random, carExitWeight),
    }).place(edge, forward, s);
    agent.speed = edge.props.speed * T.startSpeedFactor;
    return agent;
  }

  function addCarBody(agent) {
    const body = physics.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(agent.follower.x, agent.y ?? 0, agent.follower.z));
    body.userData = { car: true };
    physics.createCollider(RAPIER.ColliderDesc.cuboid(CAR_HALF_WIDTH, 0.6, CAR_HALF_LENGTH).setTranslation(0, 0.85, 0), body);
    agent.body = body;
  }

  function removeCarBody(agent) {
    if (agent.body) physics.removeRigidBody(agent.body);
    agent.body = null;
  }

  let roadCandidates = [];
  let candidateTime = Infinity;
  const candidateFocus = new THREE.Vector3(Infinity, 0, 0);

  function refreshCandidates(focus) {
    roadCandidates = roads.near(focus.x, focus.z, T.candidateRadius).map((edge) => ({ edge, weight: edge.props.weight * edge.length }));
    walkCandidates = walks.near(focus.x, focus.z, P.candidateRadius)
      .filter((edge) => edge.walkFactor > 0)
      .map((edge) => ({ edge, weight: edge.props.weight * edge.walkFactor * edge.length }));
    // Only the part of each edge within the radius counts (the index returns whole grid cells).
    const radius = P.candidateRadius;
    walkCapacity = walkCandidates.reduce((sum, { edge, weight }) => {
      const inside = edge.points.filter((point) => Math.hypot(point.x - focus.x, point.z - focus.z) < radius).length;
      return sum + weight * inside / edge.points.length;
    }, 0) / P.weightedMetresPerPerson;
    candidateFocus.copy(focus);
    candidateTime = 0;
  }

  function pickWeighted(list) {
    let total = 0;
    for (const entry of list) total += entry.weight;
    let roll = random() * total;
    for (const entry of list) {
      roll -= entry.weight;
      if (roll < 0) return entry.edge;
    }
    return list.at(-1)?.edge ?? null;
  }

  function trySpawnCar(focus) {
    const edge = pickWeighted(roadCandidates);
    if (!edge || edge.length < T.minEdgeLength) return;
    const forward = canTravel(edge, true) && (!canTravel(edge, false) || random() < 0.5);
    if (!canTravel(edge, forward)) return;
    const s = random() * edge.length;
    const pose = sampleTravel(edge, forward, s, {});
    const distance = Math.hypot(pose.x - focus.x, pose.z - focus.z);
    if (distance < T.spawnMinDistance || distance > T.spawnMaxDistance) return;
    const y = surfaceAt(pose.x, pose.z, null, edge.props.bridge);
    if (distance < T.spawnHiddenWithin && inView(pose.x, y + 1, pose.z, 3)) return;
    for (const other of cars) {
      if (Math.hypot(other.follower.x - pose.x, other.follower.z - pose.z) < T.minSpacing) return;
    }
    const agent = createCarAgent(edge, forward, s);
    agent.y = y;
    cars.push(agent);
  }

  const obstacles = [];
  const scratch = {};

  function updateCars(dt, focus, players) {
    const wantedCars = state.enabled ? Math.round(T.maxCars * state.trafficDensity * trafficAtHour(environmentHours)) : 0;
    if (cars.length < wantedCars && roadCandidates.length) {
      for (let attempt = 0; attempt < 3; attempt++) trySpawnCar(focus);
    }

    // Everything a car must not drive into.
    obstacles.length = 0;
    for (const agent of cars) obstacles.push({ x: agent.follower.x, z: agent.follower.z, half: CAR_HALF_LENGTH, agent, speed: agent.speed });
    for (const person of people) obstacles.push({ x: person.x, z: person.z, half: 0.4, person, speed: 0 });
    for (const player of players) obstacles.push({ x: player.x, z: player.z, half: player.half, speed: player.speed });

    for (let index = cars.length - 1; index >= 0; index--) {
      const agent = cars[index];
      const follower = agent.follower;
      const distanceToFocus = Math.hypot(follower.x - focus.x, follower.z - focus.z);
      const surplus = cars.length > wantedCars + 2 && distanceToFocus > T.surplusDistance && !inView(follower.x, agent.y + 1, follower.z, 3);
      if (!follower.alive || distanceToFocus > T.despawnDistance || surplus) {
        removeCarBody(agent);
        cars.splice(index, 1);
        continue;
      }
      const edge = follower.edge;
      const cruise = edge.props.speed * agent.temper;
      let target = cruise;

      // Bends ahead on this edge.
      if (!follower.curve) {
        const here = sampleTravel(edge, follower.forward, follower.s, scratch);
        const hx = here.dx; const hz = here.dz;
        const ahead = sampleTravel(edge, follower.forward, Math.min(edge.length, follower.s + T.bendLookAhead), scratch);
        const bend = Math.acos(Math.max(-1, Math.min(1, hx * ahead.dx + hz * ahead.dz)));
        target = Math.min(target, THREE.MathUtils.lerp(cruise, T.bendSpeed, Math.min(1, bend / 1.2)));
      }

      // The junction ahead: slow down for the turn, give way to bigger roads and to the right.
      const next = follower.curve ? null : follower.peekNext();
      const toNode = follower.distanceToNode();
      if (next && !follower.curve) {
        const turn = next.angle ?? 0;
        const turnSpeed = turn > 2.6 ? T.uTurnSpeed : THREE.MathUtils.lerp(cruise, T.turnSpeed, Math.min(1, turn / (Math.PI / 2)));
        target = Math.min(target, Math.sqrt(turnSpeed * turnSpeed + 2 * T.junctionDeceleration * Math.max(0, toNode - 7)));
        if (toNode < T.yieldDistance && agent.waited < T.maxWaitBeforeIgnoring) {
          const node = follower.forward ? edge.to : edge.from;
          const end = sampleTravel(edge, follower.forward, edge.length, scratch);
          const rightX = -end.dz; const rightZ = end.dx;
          let yieldTo = false;
          for (const other of cars) {
            if (other === agent) continue;
            const of = other.follower;
            const otherNode = of.curve ? null : (of.forward ? of.edge.to : of.edge.from);
            // A car turning inside this junction blocks it.
            if (of.curve && Math.hypot(of.x - node.x, of.z - node.z) < 12 && Math.hypot(follower.x - node.x, follower.z - node.z) > 6) {
              yieldTo = true;
              break;
            }
            if (otherNode !== node || of.distanceToNode() > 22 || other.speed < 0.3 && other.waited < 0.5) continue;
            if (of.edge === edge) continue;
            const rankMine = edge.props.rank;
            const rankOther = of.edge.props.rank;
            const fromRight = (of.x - node.x) * rightX + (of.z - node.z) * rightZ > 2;
            if (rankOther > rankMine || (rankOther === rankMine && fromRight)) {
              yieldTo = true;
              break;
            }
          }
          if (yieldTo) {
            target = Math.min(target, Math.sqrt(2 * T.yieldDeceleration * Math.max(0, toNode - 8)));
          }
        }
      }

      // Whatever is ahead in this lane: keep a time gap and stop before it.
      const dirX = follower.dx; const dirZ = follower.dz;
      let gap = Infinity;
      for (const obstacle of obstacles) {
        if (obstacle.agent === agent) continue;
        const rx = obstacle.x - follower.x;
        const rz = obstacle.z - follower.z;
        const along = rx * dirX + rz * dirZ;
        if (along <= 0 || along > T.lookAhead) continue;
        const lateral = Math.abs(rx * -dirZ + rz * dirX);
        const reach = CAR_HALF_WIDTH + (obstacle.person ? 0.5 : CAR_HALF_WIDTH) + 0.25;
        if (lateral > reach) continue;
        gap = Math.min(gap, along - CAR_HALF_LENGTH - obstacle.half);
      }
      if (gap < Infinity) {
        const safe = Math.max(0, gap - T.stopGap);
        target = Math.min(target, Math.min(safe / T.followTime, Math.sqrt(2 * T.followDeceleration * safe)));
      }

      // Waiting too long (a deadlock at a junction) lets the car creep on.
      if (target < 0.3 && agent.speed < 0.3) agent.waited += dt;
      else agent.waited = Math.max(0, agent.waited - dt * 2);
      if (agent.waited > T.deadlockSeconds) agent.waited = 0;

      if (agent.speed < target) agent.speed = Math.min(target, agent.speed + T.acceleration * dt);
      else agent.speed = Math.max(target, agent.speed - (agent.speed - target > 3 ? T.hardBraking : T.braking) * dt);
      agent.brake = target < agent.speed - 0.4 || agent.speed < 0.2 ? 1 : 0;
      if (next && next.angle !== undefined) agent.turnAngle = next.angle;
      follower.advance(agent.speed * dt);

      // Height and pitch from the surface under the front and rear axles.
      const fx = follower.x + dirX * 1.45; const fz = follower.z + dirZ * 1.45;
      const bx = follower.x - dirX * 1.45; const bz = follower.z - dirZ * 1.45;
      const bridge = follower.edge.props.bridge;
      const nearY = agent.y ?? null;
      const front = surfaceAt(fx, fz, nearY, bridge);
      const back = surfaceAt(bx, bz, nearY, bridge);
      agent.y = (front + back) / 2;
      agent.pitch = Math.atan2(front - back, 2.9);
      agent.yaw = Math.atan2(-follower.dx, -follower.dz);

      const wantsBody = distanceToFocus < T.bodyDistance;
      if (wantsBody && !agent.body) addCarBody(agent);
      else if (!wantsBody && agent.body) removeCarBody(agent);
      if (agent.body) {
        agent.body.setNextKinematicTranslation({ x: follower.x, y: agent.y + ROAD_Y, z: follower.z });
        agent.body.setNextKinematicRotation(new THREE.Quaternion().setFromEuler(new THREE.Euler(agent.pitch, agent.yaw, 0, "YXZ")));
      }
    }
  }

  // --- parked cars --------------------------------------------------------------------------
  /** Parked cars by source (street edge or car park), generated deterministically once in range. */
  const parkedSources = new Map();
  const parkingAreas = (world.mapAreas ?? [])
    .filter((area) => area.kind === "parking" && area.points?.length >= 4)
    .map((area, index) => {
      const ring = area.points.map((point) => toLocal(point.lon, point.lat));
      let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
      for (const point of ring) {
        minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
        minZ = Math.min(minZ, point.z); maxZ = Math.max(maxZ, point.z);
      }
      return { index, ring, minX, maxX, minZ, maxZ, x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 };
    });

  const box = new RAPIER.Cuboid(CAR_HALF_WIDTH, 0.5, CAR_HALF_LENGTH);
  function blockedByWall(x, y, z, yaw) {
    const half = yaw / 2;
    return Boolean(physics.intersectionWithShape(
      { x, y: y + 0.9, z }, { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }, box,
      undefined, WALL_QUERY_GROUPS,
    ));
  }

  /** Street spots left out, by reason (for debugParked). */
  const parkedRejects = {};
  const reject = (reason) => { parkedRejects[reason] = (parkedRejects[reason] ?? 0) + 1; };
  function parkedOnStreet(edge) {
    const list = [];
    const occupancy = K.occupancy[edge.way.type];
    if (!occupancy || edge.length < K.minStreetLength || edge.props.bridge || edge.props.width < K.minStreetWidth) { reject("street"); return list; }
    // A narrow street has cars along one side only (which one is fixed per street).
    const sides = edge.props.width >= K.twoSidesMinWidth ? [1, -1] : [hash01(edge.way.id ?? edge.id, 5) < 0.5 ? 1 : -1];
    // Footways crossing the street without a shared node: no parking right at the crossing.
    const crossings = [];
    for (const other of walks.near(sampleEdge(edge, edge.length / 2, scratchPose).x, scratchPose.z, edge.length / 2 + 10)) {
      if (other.props.sidewalk || other.way === edge.way) continue;
      for (let i = 0; i < other.points.length - 1; i++) {
        for (let j = 0; j < edge.points.length - 1; j++) {
          const hit = segmentHit(edge.points[j], edge.points[j + 1], other.points[i], other.points[i + 1]);
          if (hit !== null) crossings.push(edge.cum[j] + hit * (edge.cum[j + 1] - edge.cum[j]));
        }
      }
    }
    const mid = sampleEdge(edge, edge.length / 2, {});
    // Built-up land usually stops at the street, so look beside it rather than on it.
    const builtUp = edge.way.type === "living_street" || [12, 25].some((reach) => [1, -1].some((side) =>
      urban.contains(mid.x - mid.dz * reach * side, mid.z + mid.dx * reach * side)));
    if (!builtUp) { reject("notBuiltUp"); return list; }
    const roadField = world.roadNetwork;
    for (let along = K.streetEndMargin; along < edge.length - K.streetEndMargin; along += K.streetSpacing) {
      if (crossings.some((at) => Math.abs(at - along) < K.crossingClearance)) { reject("crossing"); continue; }
      for (const side of sides) {
        if (hash01(edge.id, Math.round(along * 10), side) > occupancy) continue;
        const pose = sampleEdge(edge, along, {});
        const offset = edge.props.width / 2 + K.kerbOffset;
        const x = pose.x - pose.dz * offset * side;
        const z = pose.z + pose.dx * offset * side;
        // Not on lawns of parks, fields, in water …
        if (noParking.contains(x, z) || water.contains(x, z)) { reject("area"); continue; }
        // Not on another carriageway (junctions, driveways); a footway beside it is fine.
        const sample = roadField?.sample(x, z);
        if (sample?.way && sample.way !== edge.way && sample.distance < 0.3 && DRIVE_CLASSES[sample.way.type]) continue;
        // Right side faces along the edge, left side against it (as the traffic there).
        const yaw = Math.atan2(-pose.dx * side, -pose.dz * side);
        list.push({ x, z, yaw, paint: randomPaint(createRandom(edge.id * 977 + Math.round(along * 13) + side)) });
      }
    }
    return list;
  }

  function parkedInLot(area) {
    const list = [];
    // Rows along the longest side of the car park.
    let best = 0; let dirX = 1; let dirZ = 0;
    for (let i = 0; i < area.ring.length - 1; i++) {
      const dx = area.ring[i + 1].x - area.ring[i].x;
      const dz = area.ring[i + 1].z - area.ring[i].z;
      const length = Math.hypot(dx, dz);
      if (length > best) { best = length; dirX = dx / length; dirZ = dz / length; }
    }
    const crossX = -dirZ; const crossZ = dirX;
    const span = Math.hypot(area.maxX - area.minX, area.maxZ - area.minZ) / 2 + 3;
    const occupancy = K.lotOccupancyMin + hash01(area.index, 7) * K.lotOccupancyRange;
    const roadField = world.roadNetwork;
    for (let row = -span; row <= span; row += K.lotRowSpacing) {
      for (let column = -span; column <= span; column += K.lotColumnSpacing) {
        const x = area.x + dirX * column + crossX * row;
        const z = area.z + dirZ * column + crossZ * row;
        if (!insidePolygon(x, z, area.ring)) continue;
        // The whole car inside the car park, off the aisles.
        let inside = true;
        for (const [a, b] of [[1.1, 2.5], [-1.1, 2.5], [1.1, -2.5], [-1.1, -2.5]]) {
          if (!insidePolygon(x + dirX * a + crossX * b, z + dirZ * a + crossZ * b, area.ring)) inside = false;
        }
        if (!inside) continue;
        if ((roadField?.distance(x, z) ?? 9) < 1.2) continue;
        if (hash01(area.index, Math.round(row * 7), Math.round(column * 7)) > occupancy) continue;
        const flip = hash01(area.index, Math.round(column * 3), 11) < 0.5 ? 1 : -1;
        const yaw = Math.atan2(-crossX * flip, -crossZ * flip);
        list.push({ x, z, yaw, paint: randomPaint(createRandom(area.index * 7919 + Math.round(row * 31) + Math.round(column * 17))) });
      }
    }
    return list;
  }

  function materialise(list) {
    const kept = [];
    for (const car of list) {
      const y = surfaceAt(car.x, car.z, null, false) + 0.03;
      if (blockedByWall(car.x, y, car.z, car.yaw)) continue;
      car.y = y;
      const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed()
        .setTranslation(car.x, y, car.z)
        .setRotation({ x: 0, y: Math.sin(car.yaw / 2), z: 0, w: Math.cos(car.yaw / 2) }));
      body.userData = { car: true };
      physics.createCollider(RAPIER.ColliderDesc.cuboid(CAR_HALF_WIDTH, 0.6, CAR_HALF_LENGTH).setTranslation(0, 0.85, 0), body);
      car.body = body;
      kept.push(car);
    }
    return kept;
  }

  let parkedTimer = Infinity;
  function updateParked(dt, focus) {
    parkedTimer += dt;
    if (parkedTimer < 1) return;
    parkedTimer = 0;
    const wanted = new Set();
    if (state.enabled && state.parkedDensity > 0) {
      for (const edge of roads.near(focus.x, focus.z, K.radius - 20)) {
        const mid = sampleEdge(edge, edge.length / 2, scratch);
        if (Math.hypot(mid.x - focus.x, mid.z - focus.z) < K.radius) wanted.add(`e${edge.id}`);
      }
      for (const area of parkingAreas) {
        if (Math.hypot(area.x - focus.x, area.z - focus.z) < K.radius) wanted.add(`p${area.index}`);
      }
    }
    for (const [key, list] of parkedSources) {
      if (wanted.has(key)) continue;
      for (const car of list) physics.removeRigidBody(car.body);
      parkedSources.delete(key);
    }
    let created = 0;
    for (const key of wanted) {
      // A few new sources per second: their wall tests and bodies cost a little.
      if (parkedSources.has(key) || created >= K.newSourcesPerSecond) continue;
      const source = key[0] === "e"
        ? parkedOnStreet(roads.edges[Number(key.slice(1))])
        : parkedInLot(parkingAreas[Number(key.slice(1))]);
      const thinned = source.filter((car, index) => hash01(index, key.length, 3) < state.parkedDensity);
      parkedSources.set(key, materialise(thinned));
      created++;
    }
  }

  // --- pedestrians --------------------------------------------------------------------------
  const people = [];
  let walkCandidates = [];
  let walkCapacity = 0;

  function walkOffset(person, edge, forward) {
    if (edge.props.sidewalk) {
      // The person's side in the edge's own direction; switch over where that side is closed.
      let side = forward ? person.side : -person.side;
      if (!(edge.walkSides & sideBit(side))) side = -side;
      return (forward ? side : -side) * (edge.props.width / 2 + P.sidewalkOffset);
    }
    return person.side * Math.min(edge.props.width * 0.25, 0.45) * person.jitter;
  }

  function walkExitWeight(exit) {
    const straight = (1 + Math.cos(exit.angle)) / 2;
    // A U-turn keeps a little weight, so a dead end of allowed paths turns people round.
    const uTurn = exit.angle > 2.9;
    return exit.edge.props.weight * (uTurn ? 1 : exit.edge.walkFactor) * (0.35 + straight) * (uTurn ? 0.05 : 1);
  }

  // People beside a street (no OSM footway) can be led into a wall the OSM data does not know
  // about (a building on the pavement line, a fence): that side of the edge is closed then.
  const personBall = new RAPIER.Ball(0.25);
  const isCarCollider = (collider) => Boolean(collider.parent()?.userData?.car);
  function walksIntoWall(person) {
    return Boolean(physics.intersectionWithShape(
      { x: person.x, y: person.y + 1, z: person.z }, { x: 0, y: 0, z: 0, w: 1 }, personBall,
      undefined, WALL_QUERY_GROUPS, undefined, undefined, (collider) => !isCarCollider(collider),
    ));
  }

  function trySpawnPerson(focus) {
    const edge = pickWeighted(walkCandidates);
    if (!edge || edge.length < P.minEdgeLength) return;
    const s = random() * edge.length;
    const forward = random() < 0.5;
    const person = {
      side: random() < 0.5 ? 1 : -1,
      jitter: random(),
      look: randomLook(random),
      pace: P.paceMin + random() * P.paceRange,
      speed: 0,
      phase: random() * Math.PI * 2,
      stride: 0,
      pause: 0,
      dodgeX: 0,
      dodgeZ: 0,
      y: null,
    };
    person.follower = new PathFollower({
      cornerRadius: P.cornerRadius,
      offsetFor: (e, f) => walkOffset(person, e, f),
      chooseNext: (e, f) => pickExit(exitsAt(e, f), random, walkExitWeight),
    }).place(edge, forward, s);
    const { x, z } = person.follower;
    const distance = Math.hypot(x - focus.x, z - focus.z);
    if (distance < P.spawnMinDistance || distance > P.spawnMaxDistance) return;
    const y = surfaceAt(x, z, null, edge.props.bridge);
    if (distance < P.spawnHiddenWithin && inView(x, y + 1, z, 1)) return;
    person.x = x;
    person.z = z;
    person.y = y;
    person.wallTimer = random() * P.wallCheckSeconds;
    if (edge.props.sidewalk && walksIntoWall(person)) return;
    people.push(person);
  }

  function updatePeople(dt, focus, playerCar) {
    const wantedPeople = state.enabled ? Math.round(Math.min(P.maxPeople, walkCapacity) * state.pedestrianDensity * pedestriansAtHour(environmentHours) * weatherPeople) : 0;
    if (people.length < wantedPeople && walkCandidates.length) {
      for (let attempt = 0; attempt < 4; attempt++) trySpawnPerson(focus);
    }
    for (let index = people.length - 1; index >= 0; index--) {
      const person = people[index];
      const follower = person.follower;
      const distance = Math.hypot(follower.x - focus.x, follower.z - focus.z);
      const surplus = people.length > wantedPeople + 3 && distance > P.surplusDistance && !inView(person.x, person.y + 1, person.z, 1);
      if (!follower.alive || distance > P.despawnDistance || surplus) {
        people.splice(index, 1);
        continue;
      }
      // Now and then someone stops for a while (a shop window, a chat, the phone).
      if (person.pause > 0) person.pause -= dt;
      else if (random() < dt * P.pauseChance) person.pause = P.pauseMin + random() * P.pauseRange;

      // Step aside from a car coming at them.
      let target = person.pause > 0 ? 0 : person.pace;
      let dodge = false;
      if (playerCar && playerCar.speed > 1.5) {
        const rx = person.x - playerCar.x;
        const rz = person.z - playerCar.z;
        const along = (rx * playerCar.dirX + rz * playerCar.dirZ);
        const lateral = rx * -playerCar.dirZ + rz * playerCar.dirX;
        if (along > -1 && along < 6 + playerCar.speed * 1.2 && Math.abs(lateral) < 2.6) {
          const sign = lateral >= 0 ? 1 : -1;
          person.dodgeX += -playerCar.dirZ * sign * P.dodgeSpeed * dt;
          person.dodgeZ += playerCar.dirX * sign * P.dodgeSpeed * dt;
          target = 0;
          dodge = true;
        }
      }
      if (!dodge) {
        // Drift back onto the path.
        const back = Math.exp(-dt * 0.7);
        person.dodgeX *= back;
        person.dodgeZ *= back;
      }
      person.speed += (target - person.speed) * (1 - Math.exp(-dt * 4));
      follower.advance(person.speed * dt);
      person.phase += (person.speed * dt / 1.5) * Math.PI * 2 + (dodge ? dt * 12 : 0);
      person.stride = dodge ? 1.4 : person.speed / 1.35;
      person.x = follower.x + person.dodgeX;
      person.z = follower.z + person.dodgeZ;
      person.y = surfaceAt(person.x, person.z, person.y, follower.edge.props.bridge);
      person.yaw = Math.atan2(-follower.dx, -follower.dz);

      // Beside a street: walked into a wall? Close that side of the street for everyone.
      person.wallTimer -= dt;
      if (person.wallTimer <= 0) {
        person.wallTimer = P.wallCheckSeconds;
        const edge = follower.edge;
        if (!follower.curve && edge.props.sidewalk && walksIntoWall(person)) {
          const along = sampleTravel(edge, follower.forward, follower.s, scratch);
          const physicalSide = ((person.x - along.x) * -along.dz + (person.z - along.z) * along.dx) > 0 ? 1 : -1;
          // physicalSide is relative to the travel direction; turn it into the edge's own frame.
          edge.walkSides &= ~sideBit(follower.forward ? physicalSide : -physicalSide);
          if (!edge.walkSides) edge.walkFactor = 0;
          if (!inView(person.x, person.y + 1, person.z, 1)) {
            people.splice(index, 1);
            continue;
          }
        }
      }
    }
  }

  // --- frame --------------------------------------------------------------------------------
  let environmentHours = 12;
  let weatherPeople = 1;

  return {
    roads,
    walks,
    get cars() { return cars; },
    get people() { return people; },
    setOptions({ traffic, pedestrians, parked, enabled } = {}) {
      if (traffic !== undefined) state.trafficDensity = traffic;
      if (pedestrians !== undefined) state.pedestrianDensity = pedestrians;
      if (parked !== undefined && parked !== state.parkedDensity) {
        state.parkedDensity = parked;
        // Regenerate the parked cars at the new density.
        for (const list of parkedSources.values()) for (const car of list) physics.removeRigidBody(car.body);
        parkedSources.clear();
        parkedTimer = Infinity;
      }
      if (enabled !== undefined) state.enabled = enabled;
    },
    /**
     * `players`: [{ x, z, half }] of the player's car and walker (traffic stops for them);
     * `playerCar`: { x, z, speed, dirX, dirZ } (pedestrians dodge it); `env`: { hours, night, weather }.
     */
    update(dt, focus, { players = [], playerCar = null, env = {} } = {}) {
      dt = Math.min(dt, 0.1);
      environmentHours = env.hours ?? 12;
      weatherPeople = P.weather[env.weather] ?? 1;
      projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projection);
      candidateTime += dt;
      if (candidateTime > T.candidateRefreshSeconds || candidateFocus.distanceTo(focus) > T.candidateRefreshDistance) refreshCandidates(focus);
      updateParked(dt, focus);
      updateCars(dt, focus, players);
      updatePeople(dt, focus, playerCar);

      // Draw: moving cars, then parked ones (sorted by nothing; one draw call).
      const headlights = Math.min(1, (env.night ?? 0) * 1.4 + (env.weather === "rain" || env.weather === "fog" ? 0.5 : 0));
      let count = 0;
      for (const agent of cars) {
        if (count >= fleet.capacity) break;
        fleet.set(count++, agent.follower.x, agent.y + ROAD_Y, agent.follower.z, agent.yaw, agent.pitch, 0,
          agent.paint, headlights, agent.brake);
      }
      for (const list of parkedSources.values()) {
        for (const car of list) {
          if (count >= fleet.capacity) break;
          fleet.set(count++, car.x, car.y, car.z, car.yaw, 0, 0, car.paint, 0, 0);
        }
      }
      fleet.commit(count);

      let shown = 0;
      for (const person of people) {
        if (shown >= crowd.capacity) break;
        crowd.set(shown++, person.x, person.y + WALK_Y - 0.06, person.z, person.yaw, person.phase, person.stride, person.look);
      }
      crowd.commit(shown);
    },
    /** For DevTools: how the parked cars around (x, z) came out. */
    debugParked(x, z) {
      // `rejects`: street spots left out so far, by reason (narrow street, not built up, crossing, land use).
      const out = { sources: parkedSources.size, lots: 0, lotSpots: 0, streets: 0, streetSpots: 0, blocked: 0, rejects: { ...parkedRejects } };
      for (const area of parkingAreas) {
        if (Math.hypot(area.x - x, area.z - z) > K.radius) continue;
        out.lots++;
        const list = parkedInLot(area);
        out.lotSpots += list.length;
        for (const car of list) if (blockedByWall(car.x, surfaceAt(car.x, car.z, null, false) + 0.03, car.z, car.yaw)) out.blocked++;
      }
      for (const edge of roads.near(x, z, K.radius - 20)) {
        const list = parkedOnStreet(edge);
        if (K.occupancy[edge.way.type]) out.streets++;
        out.streetSpots += list.length;
      }
      return out;
    },
    stats() {
      let parked = 0;
      for (const list of parkedSources.values()) parked += list.length;
      return { cars: cars.length, parked, people: people.length, roadEdges: roads.edges.length, walkEdges: walks.edges.length };
    },
  };
}
