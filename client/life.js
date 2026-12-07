import * as THREE from "three";
import RAPIER from "@dimforge/rapier3d-compat";
import {
  DRIVE_CLASSES, WALK_CLASSES, PathFollower, buildNetwork, canTravel, createAreaIndex, createRandom, exitsAt, hash01,
  insidePolygon, pickExit, sampleEdge, sampleTravel, speedLimit,
} from "./lifeNetwork.js";
import { createCarFleet, randomPaint } from "./vehicles.js";
import { createCrowdMesh, randomLook } from "./humans.js";

/**
 * The town's inhabitants around the player: traffic on the OSM roads, cars parked along
 * residential streets and in car parks, and people walking on footways and pavements. All
 * of it lives on the main thread around the focus (the car, the walker or the free camera),
 * spawns out of sight and disappears when far away.
 */

// Surfaces are laid a little above the terrain (see ROAD_SURFACE_Y and KERB_HEIGHT in world.js).
const ROAD_Y = 0.13;
const WALK_Y = 0.19;
const CAR_HALF_LENGTH = 2.3;
const CAR_HALF_WIDTH = 0.96;
// Rapier groups (see car.js): kinematic NPC cars and parked cars are walls for the player.
const WALL_QUERY_GROUPS = (0x0004 << 16) | 0x0002;
const URBAN_AREA_KINDS = new Set(["residential", "retail", "commercial"]);
const PARKED_STREET_TYPES = new Set(["residential", "living_street", "unclassified", "tertiary"]);

/** How busy the streets are at an hour of the day (0–1): night quiet, rush hours busiest. */
export function trafficAtHour(hours) {
  const bump = (centre, width) => Math.exp(-(((hours - centre) / width) ** 2));
  const day = THREE.MathUtils.smoothstep(hours, 5, 7.5) * (1 - THREE.MathUtils.smoothstep(hours, 20.5, 23.5));
  return Math.min(1, 0.12 + day * 0.6 + bump(7.5, 1.2) * 0.35 + bump(16, 1.6) * 0.4);
}

/** How many people are out (0–1): few at night, most around midday and the afternoon. */
export function pedestriansAtHour(hours) {
  const day = THREE.MathUtils.smoothstep(hours, 6, 9) * (1 - THREE.MathUtils.smoothstep(hours, 19, 22.5));
  return 0.06 + day * 0.94;
}

export async function createLife({ scene, world, physics, camera }) {
  const toLocal = (lon, lat) => world.geoToLocal(lon, lat);
  const random = createRandom(0x5eed);

  // --- networks -----------------------------------------------------------------------------
  const roads = buildNetwork(world.mapWays ?? [], toLocal, (way) => {
    const drive = DRIVE_CLASSES[way.type];
    if (!drive || way.tunnel || way.area) return null;
    return {
      ...drive,
      speed: speedLimit(way),
      width: Math.max(3.2, way.width ?? 6),
      lanes: Number(way.lanes) || 0,
      bridge: Boolean(way.bridge),
    };
  });
  const walks = buildNetwork(world.mapWays ?? [], toLocal, (way) => {
    const walk = WALK_CLASSES[way.type];
    if (!walk || way.tunnel || way.area) return null;
    return { ...walk, width: way.width ?? (walk.sidewalk ? 6 : 1.5), bridge: Boolean(way.bridge) };
  });
  // Walking ignores one-way streets.
  for (const edge of walks.edges) edge.oneway = 0;

  // Built-up land: streets there have cars parked along them.
  const urban = createAreaIndex(world.mapAreas, URBAN_AREA_KINDS, toLocal);

  const surfaceAt = (x, z, nearY, bridge) => {
    if (nearY === null) nearY = world.heightAt(x, z) + (bridge ? 30 : 0);
    return world.surfaceHeight(x, z, nearY, 0.6);
  };

  // --- shared state -------------------------------------------------------------------------
  const fleet = await createCarFleet(420);
  scene.add(fleet.mesh);
  const crowd = createCrowdMesh(260);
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
      const laneWidth = Math.min(3.5, width / lanes);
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
      lane: random() < 0.75 ? 0 : 1,
      temper: 0.88 + random() * 0.22,
      speed: 0,
      y: null,
      yaw: 0,
      pitch: 0,
      brake: 0,
      waited: 0,
      body: null,
    };
    agent.follower = new PathFollower({
      cornerRadius: 7,
      offsetFor: (e, f) => laneOffset(e, f, agent.lane),
      chooseNext: (e, f) => pickExit(exitsAt(e, f), random, carExitWeight),
    }).place(edge, forward, s);
    agent.speed = edge.props.speed * 0.7;
    return agent;
  }

  function addCarBody(agent) {
    const body = physics.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(agent.follower.x, agent.y ?? 0, agent.follower.z));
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
    roadCandidates = roads.near(focus.x, focus.z, 460).map((edge) => ({ edge, weight: edge.props.weight * edge.length }));
    walkCandidates = walks.near(focus.x, focus.z, 230).map((edge) => ({ edge, weight: edge.props.weight * edge.length }));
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
    if (!edge || edge.length < 8) return;
    const forward = canTravel(edge, true) && (!canTravel(edge, false) || random() < 0.5);
    if (!canTravel(edge, forward)) return;
    const s = random() * edge.length;
    const pose = sampleTravel(edge, forward, s, {});
    const distance = Math.hypot(pose.x - focus.x, pose.z - focus.z);
    if (distance < 140 || distance > 440) return;
    const y = surfaceAt(pose.x, pose.z, null, edge.props.bridge);
    if (distance < 300 && inView(pose.x, y + 1, pose.z, 3)) return;
    for (const other of cars) {
      if (Math.hypot(other.follower.x - pose.x, other.follower.z - pose.z) < 22) return;
    }
    const agent = createCarAgent(edge, forward, s);
    agent.y = y;
    cars.push(agent);
  }

  const obstacles = [];
  const scratch = {};

  function updateCars(dt, focus, players) {
    const wantedCars = state.enabled ? Math.round(34 * state.trafficDensity * trafficAtHour(environmentHours)) : 0;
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
      const surplus = cars.length > wantedCars + 2 && distanceToFocus > 200 && !inView(follower.x, agent.y + 1, follower.z, 3);
      if (!follower.alive || distanceToFocus > 540 || surplus) {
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
        const ahead = sampleTravel(edge, follower.forward, Math.min(edge.length, follower.s + 18), scratch);
        const bend = Math.acos(Math.max(-1, Math.min(1, hx * ahead.dx + hz * ahead.dz)));
        target = Math.min(target, THREE.MathUtils.lerp(cruise, 5, Math.min(1, bend / 1.2)));
      }

      // The junction ahead: slow down for the turn, give way to bigger roads and to the right.
      const next = follower.curve ? null : follower.peekNext();
      const toNode = follower.distanceToNode();
      if (next && !follower.curve) {
        const turn = next.angle ?? 0;
        const turnSpeed = turn > 2.6 ? 2.5 : THREE.MathUtils.lerp(cruise, 4.5, Math.min(1, turn / (Math.PI / 2)));
        target = Math.min(target, Math.sqrt(turnSpeed * turnSpeed + 2 * 2.2 * Math.max(0, toNode - 7)));
        if (toNode < 24 && agent.waited < 4) {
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
            target = Math.min(target, Math.sqrt(2 * 3 * Math.max(0, toNode - 8)));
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
        if (along <= 0 || along > 45) continue;
        const lateral = Math.abs(rx * -dirZ + rz * dirX);
        const reach = CAR_HALF_WIDTH + (obstacle.person ? 0.5 : CAR_HALF_WIDTH) + 0.25;
        if (lateral > reach) continue;
        gap = Math.min(gap, along - CAR_HALF_LENGTH - obstacle.half);
      }
      if (gap < Infinity) {
        const safe = Math.max(0, gap - 2.5);
        target = Math.min(target, Math.min(safe / 1.1, Math.sqrt(2 * 4 * safe)));
      }

      // Waiting too long (a deadlock at a junction) lets the car creep on.
      if (target < 0.3 && agent.speed < 0.3) agent.waited += dt;
      else agent.waited = Math.max(0, agent.waited - dt * 2);
      if (agent.waited > 6) agent.waited = 0;

      if (agent.speed < target) agent.speed = Math.min(target, agent.speed + 2.2 * dt);
      else agent.speed = Math.max(target, agent.speed - (agent.speed - target > 3 ? 6 : 3.5) * dt);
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

      const wantsBody = distanceToFocus < 160;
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

  function parkedOnStreet(edge) {
    const list = [];
    if (!PARKED_STREET_TYPES.has(edge.way.type) || edge.length < 20) return list;
    const mid = sampleEdge(edge, edge.length / 2, {});
    // Built-up land usually stops at the street, so look beside it rather than on it.
    const builtUp = edge.way.type === "living_street" || [12, 25].some((reach) => [1, -1].some((side) =>
      urban.contains(mid.x - mid.dz * reach * side, mid.z + mid.dx * reach * side)));
    if (!builtUp) return list;
    const occupancy = edge.way.type === "living_street" ? 0.5 : edge.way.type === "residential" ? 0.34 : 0.14;
    const roadField = world.roadNetwork;
    for (let along = 9; along < edge.length - 9; along += 6.2) {
      for (const side of [1, -1]) {
        if (hash01(edge.id, Math.round(along * 10), side) > occupancy) continue;
        const pose = sampleEdge(edge, along, {});
        const offset = edge.props.width / 2 + 0.55;
        const x = pose.x - pose.dz * offset * side;
        const z = pose.z + pose.dx * offset * side;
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
    const occupancy = 0.5 + hash01(area.index, 7) * 0.35;
    const roadField = world.roadNetwork;
    for (let row = -span; row <= span; row += 5.6) {
      for (let column = -span; column <= span; column += 2.6) {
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
      for (const edge of roads.near(focus.x, focus.z, 240)) {
        const mid = sampleEdge(edge, edge.length / 2, scratch);
        if (Math.hypot(mid.x - focus.x, mid.z - focus.z) < 260) wanted.add(`e${edge.id}`);
      }
      for (const area of parkingAreas) {
        if (Math.hypot(area.x - focus.x, area.z - focus.z) < 260) wanted.add(`p${area.index}`);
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
      if (parkedSources.has(key) || created >= 12) continue;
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

  function walkOffset(person, edge) {
    if (edge.props.sidewalk) return person.side * (edge.props.width / 2 + 1.45);
    return person.side * Math.min(edge.props.width * 0.25, 0.45) * person.jitter;
  }

  function walkExitWeight(exit) {
    const straight = (1 + Math.cos(exit.angle)) / 2;
    return exit.edge.props.weight * (0.35 + straight) * (exit.angle > 2.9 ? 0.05 : 1);
  }

  function trySpawnPerson(focus) {
    const edge = pickWeighted(walkCandidates);
    if (!edge || edge.length < 3) return;
    const s = random() * edge.length;
    const forward = random() < 0.5;
    const person = {
      side: random() < 0.5 ? 1 : -1,
      jitter: random(),
      look: randomLook(random),
      pace: 1.05 + random() * 0.5,
      speed: 0,
      phase: random() * Math.PI * 2,
      stride: 0,
      pause: 0,
      dodgeX: 0,
      dodgeZ: 0,
      y: null,
    };
    person.follower = new PathFollower({
      cornerRadius: 1.6,
      offsetFor: (e) => walkOffset(person, e),
      chooseNext: (e, f) => pickExit(exitsAt(e, f), random, walkExitWeight),
    }).place(edge, forward, s);
    const { x, z } = person.follower;
    const distance = Math.hypot(x - focus.x, z - focus.z);
    if (distance < 35 || distance > 230) return;
    const y = surfaceAt(x, z, null, edge.props.bridge);
    if (distance < 90 && inView(x, y + 1, z, 1)) return;
    person.x = x;
    person.z = z;
    person.y = y;
    people.push(person);
  }

  function updatePeople(dt, focus, playerCar) {
    const wantedPeople = state.enabled ? Math.round(150 * state.pedestrianDensity * pedestriansAtHour(environmentHours) * weatherPeople) : 0;
    if (people.length < wantedPeople && walkCandidates.length) {
      for (let attempt = 0; attempt < 4; attempt++) trySpawnPerson(focus);
    }
    for (let index = people.length - 1; index >= 0; index--) {
      const person = people[index];
      const follower = person.follower;
      const distance = Math.hypot(follower.x - focus.x, follower.z - focus.z);
      const surplus = people.length > wantedPeople + 3 && distance > 70 && !inView(person.x, person.y + 1, person.z, 1);
      if (!follower.alive || distance > 270 || surplus) {
        people.splice(index, 1);
        continue;
      }
      // Now and then someone stops for a while (a shop window, a chat, the phone).
      if (person.pause > 0) person.pause -= dt;
      else if (random() < dt * 0.012) person.pause = 2 + random() * 7;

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
          person.dodgeX += -playerCar.dirZ * sign * 4.5 * dt;
          person.dodgeZ += playerCar.dirX * sign * 4.5 * dt;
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
      weatherPeople = env.weather === "rain" ? 0.35 : env.weather === "fog" ? 0.7 : 1;
      projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projection);
      candidateTime += dt;
      if (candidateTime > 2 || candidateFocus.distanceTo(focus) > 60) refreshCandidates(focus);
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
      const out = { sources: parkedSources.size, lots: 0, lotSpots: 0, streets: 0, streetSpots: 0, blocked: 0 };
      for (const area of parkingAreas) {
        if (Math.hypot(area.x - x, area.z - z) > 260) continue;
        out.lots++;
        const list = parkedInLot(area);
        out.lotSpots += list.length;
        for (const car of list) if (blockedByWall(car.x, surfaceAt(car.x, car.z, null, false) + 0.03, car.z, car.yaw)) out.blocked++;
      }
      for (const edge of roads.near(x, z, 240)) {
        const list = parkedOnStreet(edge);
        if (PARKED_STREET_TYPES.has(edge.way.type)) out.streets++;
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
