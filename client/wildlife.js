import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { createAreaIndex, createRandom } from "./lifeNetwork.js";
import { sharedUniforms } from "./materialShaders.js";
import { tunable } from "./tuning.js";

/** game.json "wildlife": bird flocks and ducks on ponds (m, m/s). */
const WILDLIFE = tunable("wildlife", {
  seed: 0xb1d5,
  birds: {
    capacity: 90,
    /** Flocks by day in fair weather and in rain. */
    flocks: 4,
    flocksInRain: 1,
    minFlockSize: 6,
    flockSizeRange: 16,
    spawnMinDistance: 120,
    spawnDistanceRange: 280,
    despawnDistance: 650,
    minCircleRadius: 35,
    circleRadiusRange: 70,
    minAltitude: 22,
    altitudeRange: 40,
    /** Angular speed of circling (rad/s): minimum and random extra. */
    minTurnSpeed: 0.12,
    turnSpeedRange: 0.1,
    driftSpeed: 1.5,
  },
  ducks: {
    capacity: 80,
    minPerPond: 2,
    perPondRange: 7,
    maleShare: 0.55,
    /** Ponds smaller than this (m) get no ducks; larger than maxPondSize are river systems. */
    minPondSize: 12,
    maxPondSize: 2500,
    pondDistance: 250,
    bankMargin: 2,
    speed: 0.35,
    turnRate: 1.5,
    minRest: 2,
    restRange: 10,
    /** Snow cover at which ponds count as frozen. */
    frozenSnow: 0.35,
  },
});

/**
 * Birds and ducks. Flocks of small dark birds (rooks, starlings) wheel over the land around
 * the focus by day; mallards paddle about on ponds near it unless they are frozen.
 */

function birdGeometry() {
  // Body along -Z, wings as flat triangles; `aWing` -1/1 marks the wings for the flap.
  const body = new THREE.ConeGeometry(0.06, 0.32, 5);
  body.rotateX(-Math.PI / 2);
  body.deleteAttribute("uv");
  const wings = new THREE.BufferGeometry();
  const positions = [];
  const wingFlags = [];
  for (const side of [-1, 1]) {
    const tri = [[0, 0, -0.06], [side * 0.42, 0, 0.04], [0, 0, 0.12]];
    const ordered = side > 0 ? tri : [tri[0], tri[2], tri[1]];
    for (const point of ordered) {
      positions.push(...point);
      wingFlags.push(side);
    }
  }
  wings.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  wings.computeVertexNormals();
  const bodyFlat = body.toNonIndexed();
  bodyFlat.setAttribute("aWing", new THREE.Float32BufferAttribute(new Float32Array(bodyFlat.attributes.position.count), 1));
  wings.setAttribute("aWing", new THREE.Float32BufferAttribute(wingFlags, 1));
  const merged = mergeGeometries([bodyFlat, wings], false);
  bodyFlat.dispose();
  wings.dispose();
  body.dispose();
  return merged;
}

function birdMaterial() {
  const material = new THREE.MeshStandardMaterial({ color: 0x1c1c1f, roughness: 0.9, side: THREE.DoubleSide });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = sharedUniforms.uTime;
    shader.vertexShader = /* glsl */ `
      uniform float uTime;
      attribute float aWing;
      attribute vec2 aFlap;
    ` + shader.vertexShader.replace("#include <begin_vertex>", /* glsl */ `
      #include <begin_vertex>
      // Flapping in bursts, gliding in between (aFlap: phase, rate).
      float pszBurst = smoothstep(-0.2, 0.4, sin(uTime * 0.7 + aFlap.x * 3.0));
      float pszFlap = sin(uTime * aFlap.y + aFlap.x) * 0.9 * pszBurst + 0.08;
      transformed.y += abs(transformed.x) * pszFlap * 1.3 * abs(aWing);
    `);
  };
  material.customProgramCacheKey = () => "psz-bird";
  return material;
}

function duckGeometry(male) {
  const parts = [];
  const coloured = (geometry, color) => {
    const flat = geometry.index ? geometry.toNonIndexed() : geometry;
    flat.deleteAttribute("uv");
    const c = new THREE.Color(color);
    const colors = new Float32Array(flat.attributes.position.count * 3);
    for (let i = 0; i < colors.length; i += 3) c.toArray(colors, i);
    flat.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    parts.push(flat);
  };
  const body = new THREE.SphereGeometry(0.17, 9, 6);
  body.scale(0.75, 0.55, 1.25);
  body.translate(0, 0.05, 0);
  coloured(body, male ? 0x9a958c : 0x7a5f40);
  const chest = new THREE.SphereGeometry(0.1, 7, 5);
  chest.translate(0, 0.08, -0.16);
  coloured(chest, male ? 0x5a3524 : 0x7a5f40);
  const tail = new THREE.ConeGeometry(0.06, 0.14, 5);
  tail.rotateX(Math.PI / 2 + 0.5);
  tail.translate(0, 0.1, 0.24);
  coloured(tail, male ? 0x2a2a2a : 0x6b5236);
  const neck = new THREE.CylinderGeometry(0.035, 0.045, 0.14, 6);
  neck.translate(0, 0.17, -0.19);
  coloured(neck, male ? 0x1d4a2a : 0x7a5f40);
  const head = new THREE.SphereGeometry(0.06, 8, 6);
  head.scale(0.9, 0.95, 1.15);
  head.translate(0, 0.26, -0.21);
  coloured(head, male ? 0x174a2c : 0x6e5538);
  const beak = new THREE.BoxGeometry(0.04, 0.02, 0.08);
  beak.translate(0, 0.245, -0.29);
  coloured(beak, male ? 0xd8b23a : 0xb07a3a);
  const merged = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** `contains(x, z)`: whether (x, z) lies in water (ponds, lakes, riverbanks mapped as areas). */
export function createWaterIndex(world) {
  return createAreaIndex(world.mapAreas, new Set(["water"]), (lon, lat) => world.geoToLocal(lon, lat));
}

export function createWildlife({ scene, world }) {
  const random = createRandom(WILDLIFE.seed);
  const B = WILDLIFE.birds;
  const D = WILDLIFE.ducks;

  // --- birds --------------------------------------------------------------------------------
  const BIRDS = B.capacity;
  const birdGeo = birdGeometry();
  const flap = new THREE.InstancedBufferAttribute(new Float32Array(BIRDS * 2), 2);
  birdGeo.setAttribute("aFlap", flap);
  const birds = new THREE.InstancedMesh(birdGeo, birdMaterial(), BIRDS);
  birds.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  birds.frustumCulled = false;
  birds.castShadow = false;
  birds.count = 0;
  scene.add(birds);
  for (let index = 0; index < BIRDS; index++) {
    flap.array[index * 2] = random() * 6.28;
    flap.array[index * 2 + 1] = 13 + random() * 6;
  }
  flap.needsUpdate = true;

  const flocks = [];
  function newFlock(focus) {
    const angle = random() * Math.PI * 2;
    const distance = B.spawnMinDistance + random() * B.spawnDistanceRange;
    const size = B.minFlockSize + Math.floor(random() * B.flockSizeRange);
    const members = [];
    for (let index = 0; index < size; index++) {
      members.push({ ox: (random() - 0.5) * 22, oy: (random() - 0.5) * 6, oz: (random() - 0.5) * 22, phase: random() * 6.28, rate: 0.6 + random() * 0.8 });
    }
    return {
      cx: focus.x + Math.cos(angle) * distance,
      cz: focus.z + Math.sin(angle) * distance,
      radius: B.minCircleRadius + random() * B.circleRadiusRange,
      altitude: B.minAltitude + random() * B.altitudeRange,
      speed: (random() < 0.5 ? -1 : 1) * (B.minTurnSpeed + random() * B.turnSpeedRange),
      angle: random() * Math.PI * 2,
      drift: random() * Math.PI * 2,
      members,
    };
  }

  // --- ducks --------------------------------------------------------------------------------
  const water = createWaterIndex(world);
  const ponds = water.areas
    // Large enough for ducks, not the outline of a whole river system.
    .filter((pond) => (pond.maxX - pond.minX) > D.minPondSize && (pond.maxZ - pond.minZ) > D.minPondSize && (pond.maxX - pond.minX) < D.maxPondSize)
    .map((pond) => ({ ...pond, ducks: null }));
  const inPond = (pond, x, z) => water.inside(pond, x, z);

  const DUCKS = D.capacity;
  const duckMeshes = [true, false].map((male) => {
    const mesh = new THREE.InstancedMesh(duckGeometry(male), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 }), DUCKS);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.count = 0;
    scene.add(mesh);
    return mesh;
  });

  function randomPointIn(pond, rng, margin = D.bankMargin) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const x = pond.minX + rng() * (pond.maxX - pond.minX);
      const z = pond.minZ + rng() * (pond.maxZ - pond.minZ);
      if (!inPond(pond, x, z)) continue;
      // Keep off the bank.
      if (![[margin, 0], [-margin, 0], [0, margin], [0, -margin]].every(([dx, dz]) => inPond(pond, x + dx, z + dz))) continue;
      return { x, z };
    }
    return null;
  }

  function populate(pond) {
    const rng = createRandom(pond.index * 2654435761);
    const count = D.minPerPond + Math.floor(rng() * D.perPondRange);
    const ducks = [];
    for (let index = 0; index < count; index++) {
      const start = randomPointIn(pond, rng);
      if (!start) break;
      ducks.push({ ...start, male: rng() < D.maleShare, heading: rng() * 6.28, target: null, rest: rng() * 5, bob: rng() * 6.28 });
    }
    return ducks;
  }

  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3(1, 1, 1);
  const euler = new THREE.Euler(0, 0, 0, "YXZ");
  let pondTimer = Infinity;
  let enabled = true;

  return {
    setEnabled(value) {
      enabled = value;
    },
    /** For DevTools: counts and duck positions. */
    stats() {
      const ducks = ponds.flatMap((pond) => pond.ducks ?? []).map(({ x, z, male }) => ({ x, z, male }));
      return { flocks: flocks.length, birds: birds.count, ducks };
    },
    update(dt, focus, env = {}) {
      dt = Math.min(dt, 0.1);
      const time = sharedUniforms.uTime.value;
      // Birds by day, fewer in rain; flocks far away are replaced by new ones nearby.
      const day = 1 - (env.night ?? 0);
      const wantedFlocks = !enabled ? 0 : Math.round((env.weather === "rain" ? B.flocksInRain : B.flocks) * Math.min(1, day * 1.4));
      for (let index = flocks.length - 1; index >= 0; index--) {
        const flock = flocks[index];
        if (Math.hypot(flock.cx - focus.x, flock.cz - focus.z) > B.despawnDistance || flocks.length > wantedFlocks) flocks.splice(index, 1);
      }
      while (flocks.length < wantedFlocks) flocks.push(newFlock(focus));
      let birdCount = 0;
      for (const flock of flocks) {
        flock.angle += flock.speed * dt;
        flock.drift += dt * 0.02;
        flock.cx += Math.cos(flock.drift) * dt * B.driftSpeed;
        flock.cz += Math.sin(flock.drift) * dt * B.driftSpeed;
        const ground = world.heightAt(flock.cx, flock.cz);
        for (const member of flock.members) {
          if (birdCount >= BIRDS) break;
          const angle = flock.angle + member.ox * 0.004;
          const wobble = Math.sin(time * member.rate + member.phase);
          const radius = flock.radius + member.oz + wobble * 4;
          const x = flock.cx + Math.cos(angle) * radius + member.ox * 0.3;
          const z = flock.cz + Math.sin(angle) * radius;
          const y = ground + flock.altitude + member.oy + Math.sin(time * 0.4 + member.phase) * 3;
          // Flying along the circle (tangent), banking into the turn.
          const tangentX = -Math.sin(angle) * Math.sign(flock.speed);
          const tangentZ = Math.cos(angle) * Math.sign(flock.speed);
          euler.set(Math.cos(time * member.rate) * 0.15, Math.atan2(-tangentX, -tangentZ), -0.35 * Math.sign(flock.speed));
          quaternion.setFromEuler(euler);
          position.set(x, y, z);
          scale.setScalar(1.1 + (member.rate - 0.6) * 0.5);
          matrix.compose(position, quaternion, scale);
          birds.setMatrixAt(birdCount++, matrix);
        }
      }
      birds.count = birdCount;
      birds.instanceMatrix.needsUpdate = true;

      // Ducks: ponds within 250 m, none when frozen.
      pondTimer += dt;
      if (pondTimer > 2) {
        pondTimer = 0;
        for (const pond of ponds) {
          const nearX = Math.max(pond.minX, Math.min(focus.x, pond.maxX));
          const nearZ = Math.max(pond.minZ, Math.min(focus.z, pond.maxZ));
          const close = Math.hypot(nearX - focus.x, nearZ - focus.z) < D.pondDistance;
          if (close && !pond.ducks) pond.ducks = populate(pond);
          else if (!close) pond.ducks = null;
        }
      }
      const frozen = sharedUniforms.uSnow.value > D.frozenSnow;
      const counts = [0, 0];
      if (enabled && !frozen) {
        for (const pond of ponds) {
          if (!pond.ducks) continue;
          for (const duck of pond.ducks) {
            if (duck.rest > 0) duck.rest -= dt;
            else if (!duck.target) duck.target = randomPointIn(pond, random);
            if (duck.target) {
              const dx = duck.target.x - duck.x;
              const dz = duck.target.z - duck.z;
              const distance = Math.hypot(dx, dz);
              if (distance < 0.4) {
                duck.target = null;
                duck.rest = D.minRest + random() * D.restRange;
              } else {
                const wanted = Math.atan2(-dx, -dz);
                let turn = wanted - duck.heading;
                turn = Math.atan2(Math.sin(turn), Math.cos(turn));
                duck.heading += Math.sign(turn) * Math.min(Math.abs(turn), dt * D.turnRate);
                const speed = D.speed * Math.max(0, Math.cos(turn));
                const nx = duck.x - Math.sin(duck.heading) * speed * dt;
                const nz = duck.z - Math.cos(duck.heading) * speed * dt;
                if (inPond(pond, nx, nz)) {
                  duck.x = nx;
                  duck.z = nz;
                } else {
                  duck.target = null;
                }
              }
            }
            duck.bob += dt;
            const slot = duck.male ? 0 : 1;
            if (counts[slot] >= DUCKS) continue;
            const y = world.heightAt(duck.x, duck.z) + 0.02 + Math.sin(duck.bob * 1.7) * 0.012;
            euler.set(Math.sin(duck.bob * 1.3) * 0.04, duck.heading, Math.sin(duck.bob * 1.1) * 0.05);
            quaternion.setFromEuler(euler);
            position.set(duck.x, y, duck.z);
            scale.setScalar(1);
            matrix.compose(position, quaternion, scale);
            duckMeshes[slot].setMatrixAt(counts[slot]++, matrix);
          }
        }
      }
      duckMeshes.forEach((mesh, slot) => {
        mesh.count = counts[slot];
        mesh.instanceMatrix.needsUpdate = true;
      });
    },
  };
}
