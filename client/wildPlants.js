import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { tunable } from "./tuning.js";

/**
 * Wild plants that soften the edges of land use: reeds along ponds, rivers and in wetlands,
 * bushes along forest edges (outside and in the undergrowth), on field margins and along
 * river banks. Placement is pure and deterministic: it depends only on world positions, so
 * tiles built independently in the worker agree and plants never double up at tile borders.
 */
export const WILD_PLANTS = tunable("wildPlants", {
  reeds: {
    // Spacing (m) of candidate spots along a shore, clump size (m) and share of the shore grown over.
    step: 0.8,
    clump: 14,
    cover: 0.55,
    // How far tufts stand into the water (negative: on the bank), m.
    reach: [-0.6, 1.8],
    height: [1.3, 2.2],
    // Wetland interior: candidate grid (m) and share grown over.
    wetlandStep: 2.2,
    wetlandCover: 0.5,
    // Share of waterway banks grown over.
    riverCover: 0.35,
  },
  bushes: {
    forestStep: 2.6,
    forestCover: 0.5,
    // Distance band (m) outside the forest edge where bushes (okrajek) grow.
    forestOutside: [0.4, 3.2],
    // Undergrowth inside the forest: candidate grid (m), depth (m) from the edge, share.
    undergrowthStep: 5,
    undergrowthDepth: 14,
    undergrowthCover: 0.3,
    fieldStep: 4,
    fieldCover: 0.12,
    riverStep: 3,
    riverCover: 0.3,
    // Size range (m, crown diameter).
    size: [1.2, 3],
  },
  colors: {
    // Tints over the tuft's own green-to-straw shading.
    reeds: ["#ffffff", "#e9f2d6", "#f6edcf", "#dce8cc", "#f0f0e0"],
    bushes: ["#4d7a3f", "#5a8446", "#678c4b", "#46703c", "#6f8a46", "#557a3a"],
  },
});

/** Hash in [0, 1) of a world position (rounded to cm) and a salt. */
export function positionHash(x, z, salt = 0) {
  const ix = Math.round(x * 100);
  const iz = Math.round(z * 100);
  const value = Math.sin(ix * 12.9898 + iz * 78.233 + salt * 37.719) * 43758.5453;
  return value - Math.floor(value);
}

function latticeHash(ix, iz, salt) {
  const value = Math.sin(ix * 157.31 + iz * 311.7 + salt * 71.3 + 0.5) * 43758.5453;
  return value - Math.floor(value);
}

/** Smooth value noise in [0, 1] with a cell of `scale` m. */
export function clumpNoise(x, z, scale, salt = 0) {
  const px = x / scale;
  const pz = z / scale;
  const ix = Math.floor(px);
  const iz = Math.floor(pz);
  const fx = px - ix;
  const fz = pz - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = latticeHash(ix, iz, salt);
  const b = latticeHash(ix + 1, iz, salt);
  const c = latticeHash(ix, iz + 1, salt);
  const d = latticeHash(ix + 1, iz + 1, salt);
  const top = a + (b - a) * ux;
  return top + (c + (d - c) * ux - top) * uz;
}

/** Whether a spot is grown over: clumps of `clump` m covering about `cover` of the ground. */
export function inClump(x, z, clump, cover, salt) {
  if (cover <= 0) return false;
  if (cover >= 1) return true;
  // The noise is roughly bell-shaped around 0.5: map cover to a threshold that keeps about that share.
  const threshold = 0.5 + (0.5 - cover) * 0.75;
  return clumpNoise(x, z, clump, salt) > threshold;
}

/**
 * Spots along a closed ring of {x, z}, every `step` m from a fixed world grid (spots are
 * placed where the edge crosses multiples of `step` along it, measured per edge from the
 * vertex nearest the world origin side, so both pieces of a split edge agree), pushed
 * `offset(x, z)` m to the outside (negative: inside). `accept(x, z)` filters the base points.
 */
export function ringSpots(ring, step, offset, accept = () => true) {
  const count = ring.length;
  if (count < 3) return [];
  let area = 0;
  for (let i = 0; i < count; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % count];
    area += a.x * b.z - b.x * a.z;
  }
  // Right of an edge (−dz, dx) points outside when the ring winds clockwise in (x, z) (area < 0).
  const outward = area < 0 ? 1 : -1;
  const spots = [];
  for (let i = 0; i < count; i++) {
    let a = ring[i];
    let b = ring[(i + 1) % count];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    if (length < 1e-6) continue;
    const nx = (-(b.z - a.z) / length) * outward;
    const nz = ((b.x - a.x) / length) * outward;
    // Walk each edge from its lexicographically smaller end, so the walk does not depend on winding.
    if (b.x < a.x || (b.x === a.x && b.z < a.z)) [a, b] = [b, a];
    const parts = Math.max(1, Math.round(length / step));
    for (let k = 0; k < parts; k++) {
      const t = (k + 0.5) / parts;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      if (!accept(x, z)) continue;
      const distance = offset(x, z);
      spots.push({ x: x + nx * distance, z: z + nz * distance, baseX: x, baseZ: z });
    }
  }
  return spots;
}

/** Spots along both sides of a polyline, `offset(x, z, side)` m from its centre line. */
export function lineSpots(points, step, offset, accept = () => true) {
  const spots = [];
  for (let i = 1; i < points.length; i++) {
    let a = points[i - 1];
    let b = points[i];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    if (length < 1e-6) continue;
    if (b.x < a.x || (b.x === a.x && b.z < a.z)) [a, b] = [b, a];
    const nx = -(b.z - a.z) / length;
    const nz = (b.x - a.x) / length;
    const parts = Math.max(1, Math.round(length / step));
    for (let k = 0; k < parts; k++) {
      const t = (k + 0.5) / parts;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      for (const side of [-1, 1]) {
        if (!accept(x, z, side)) continue;
        const distance = offset(x, z, side) * side;
        // nx, nz: unit normal from the line towards the spot's side.
        spots.push({ x: x + nx * distance, z: z + nz * distance, side, nx: nx * side, nz: nz * side });
      }
    }
  }
  return spots;
}

/** Spots of a world-aligned grid (`step` m, jittered) inside a bounding box. */
export function gridSpots(minX, maxX, minZ, maxZ, step, salt, accept) {
  const spots = [];
  for (let gx = Math.floor(minX / step); gx <= Math.floor(maxX / step); gx++) {
    for (let gz = Math.floor(minZ / step); gz <= Math.floor(maxZ / step); gz++) {
      const x = (gx + 0.15 + latticeHash(gx, gz, salt) * 0.7) * step;
      const z = (gz + 0.15 + latticeHash(gx, gz, salt + 1) * 0.7) * step;
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      if (accept(x, z)) spots.push({ x, z });
    }
  }
  return spots;
}

/**
 * A reed tuft about 1 m high (scaled per instance): thin tapering blades leaning outwards,
 * green at the foot and straw-coloured at the tip, a few with a brown cattail head. Vertex
 * colours carry the shading; the instance colour tints it.
 */
export function reedTuftGeometry() {
  const positions = [];
  const colors = [];
  const base = new THREE.Color(0x4f6b2e);
  const tip = new THREE.Color(0xb7ac6a);
  const head = new THREE.Color(0x5a3c22);
  const color = new THREE.Color();
  const blades = 11;
  for (let i = 0; i < blades; i++) {
    const angle = (i / blades) * Math.PI * 2 + latticeHash(i, 3, 9) * 0.8;
    const lean = 0.08 + latticeHash(i, 5, 9) * 0.22;
    const height = 0.65 + latticeHash(i, 7, 9) * 0.4;
    const width = 0.022 + latticeHash(i, 11, 9) * 0.014;
    const rootX = Math.cos(angle) * 0.07;
    const rootZ = Math.sin(angle) * 0.07;
    const tipX = rootX + Math.cos(angle) * lean;
    const tipZ = rootZ + Math.sin(angle) * lean;
    // Blade across its lean direction.
    const sideX = -Math.sin(angle) * width;
    const sideZ = Math.cos(angle) * width;
    const midX = (rootX + tipX) / 2 + Math.cos(angle) * lean * 0.15;
    const midZ = (rootZ + tipZ) / 2 + Math.sin(angle) * lean * 0.15;
    const quad = (x0, y0, z0, w0, x1, y1, z1, w1, c0, c1) => {
      const a = [x0 - sideX * w0, y0, z0 - sideZ * w0];
      const b = [x0 + sideX * w0, y0, z0 + sideZ * w0];
      const c = [x1 + sideX * w1, y1, z1 + sideZ * w1];
      const d = [x1 - sideX * w1, y1, z1 - sideZ * w1];
      for (const [p, col] of [[a, c0], [b, c0], [c, c1], [a, c0], [c, c1], [d, c1]]) {
        positions.push(...p);
        colors.push(col.r, col.g, col.b);
      }
    };
    const c0 = base.clone();
    const c1 = color.copy(base).lerp(tip, 0.45).clone();
    const c2 = tip.clone();
    quad(rootX, 0, rootZ, 1, midX, height * 0.55, midZ, 0.8, c0, c1);
    quad(midX, height * 0.55, midZ, 0.8, tipX, height, tipZ, 0.05, c1, c2);
    // Every third stem carries a cattail head just below its tip.
    if (i % 3 === 0) {
      const hx = rootX + (tipX - rootX) * 0.8;
      const hz = rootZ + (tipZ - rootZ) * 0.8;
      const hy = height * 0.8;
      const r = 0.035;
      for (let s = 0; s < 4; s++) {
        const a0 = (s / 4) * Math.PI * 2;
        const a1 = ((s + 1) / 4) * Math.PI * 2;
        const p = (a, y) => [hx + Math.cos(a) * r, y, hz + Math.sin(a) * r];
        for (const q of [p(a0, hy - 0.12), p(a1, hy - 0.12), p(a1, hy + 0.06), p(a0, hy - 0.12), p(a1, hy + 0.06), p(a0, hy + 0.06)]) {
          positions.push(...q);
          colors.push(head.r, head.g, head.b);
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  // Thin blades lit as if facing up a little: no black backsides.
  const normals = geometry.attributes.normal;
  for (let i = 0; i < normals.count; i++) {
    const n = new THREE.Vector3(normals.getX(i), Math.abs(normals.getY(i)) + 0.8, normals.getZ(i)).normalize();
    normals.setXYZ(i, n.x, n.y, n.z);
  }
  return geometry;
}

/**
 * A bush about 1 m across (scaled per instance): five leafy lumps merged into one irregular
 * crown, darker at the foot, with lighter young growth on top and a speckle of leaves.
 */
export function bushGeometry() {
  // Lumps of foliage around a taller centre, a little lopsided.
  const lumps = [
    { x: 0, y: 0.5, z: 0, r: 0.4 },
    { x: 0.24, y: 0.36, z: 0.1, r: 0.3 },
    { x: -0.2, y: 0.34, z: -0.16, r: 0.31 },
    { x: -0.08, y: 0.3, z: 0.24, r: 0.27 },
    { x: 0.12, y: 0.72, z: -0.08, r: 0.24 },
  ];
  const parts = lumps.map(({ x, y, z, r }, index) => {
    const geometry = new THREE.IcosahedronGeometry(r, 1);
    const position = geometry.attributes.position;
    for (let i = 0; i < position.count; i++) {
      const px = position.getX(i);
      const py = position.getY(i);
      const pz = position.getZ(i);
      // Leafy bumps from the vertex direction (shared corners move together, so no cracks).
      const bump = 0.85 + clumpNoise(px * 9 + index * 3, pz * 9 + py * 7, 1, index) * 0.3;
      position.setXYZ(i, x + px * bump, Math.max(0.02, y + py * bump * 0.9), z + pz * bump);
    }
    geometry.deleteAttribute("uv");
    return geometry;
  });
  const geometry = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  geometry.computeVertexNormals();
  const position = geometry.attributes.position;
  const colors = new Float32Array(position.count * 3);
  for (let i = 0; i < position.count; i++) {
    const px = position.getX(i);
    const py = position.getY(i);
    const pz = position.getZ(i);
    // Darker inside and at the foot, lighter young shoots on top, leafy speckle in between.
    const height = Math.min(1, py / 0.95);
    const speckle = clumpNoise(px * 23, pz * 23 + py * 17, 1, 5);
    const shade = (0.55 + height * 0.45) * (0.82 + speckle * 0.3);
    const fresh = Math.max(0, height - 0.6) * speckle;
    colors.set([shade * (1 + fresh * 0.25), shade * (1 + fresh * 0.2), shade * (1 - fresh * 0.2)], i * 3);
  }
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  return geometry;
}
