import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { tunable } from "./tuning.js";

/**
 * Small everyday objects that make the world look lived in: waste bins and mailboxes at
 * garden gates, woodpiles and benches in gardens, hay bales on meadows, benches with litter
 * bins along park paths and hunting stands (ambony) at forest edges. Geometry only: placement
 * lives in world.js (it needs the plots, fields and paths), seeded by world positions.
 *
 * Every model is one merged geometry with vertex colours, built once, standing on y = 0 and
 * facing +z (its front, e.g. a bench's seat side or a bin's lid hinge at the back).
 */
export const PROPS = tunable("props", {
  // Share of house plots with bins at the gate, a mailbox, a woodpile, a garden bench.
  gardenBins: 0.8,
  mailbox: 0.65,
  woodpile: 0.35,
  gardenBench: 0.3,
  // Share of hay meadows with bales, and bales per hectare on those.
  baleFields: 0.45,
  balesPerHectare: 6,
  // Park paths: a bench every this many metres (on alternating sides), a bin by every other one.
  benchSpacing: 28,
  // A hunting stand per this many metres of forest edge facing open land (on average).
  huntingStandSpacing: 450,
  // Lid colours of segregated waste bins (mixed, plastics, paper, bio, glass).
  binLids: ["#2b2d2f", "#d9b52b", "#2f62a8", "#6b4a2f", "#3f7d3f"],
});

function colored(geometry, color) {
  const c = new THREE.Color(color);
  const count = geometry.attributes.position.count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) colors.set([c.r, c.g, c.b], i * 3);
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  return geometry;
}

/** Merges parts given as [geometry, colour], dropping UVs so every part has the same attributes. */
function assemble(parts) {
  const prepared = parts.map(([geometry, color]) => {
    const flat = geometry.index ? geometry.toNonIndexed() : geometry;
    flat.deleteAttribute("uv");
    if (!flat.attributes.normal) flat.computeVertexNormals();
    return colored(flat, color);
  });
  const merged = mergeGeometries(prepared, false);
  for (const part of prepared) part.dispose();
  return merged;
}

const box = (w, h, d, x = 0, y = 0, z = 0) => new THREE.BoxGeometry(w, h, d).translate(x, y + h / 2, z);

/** A 240 l wheelie bin: graphite body, the lid in `lid` colour, two wheels at the back. */
export function wheelieBinGeometry(lid) {
  const body = new THREE.CylinderGeometry(0.33, 0.27, 1, 4, 1).rotateY(Math.PI / 4).scale(1.15, 1, 1.3).translate(0, 0.53, 0);
  return assemble([
    [body, 0x34383b],
    [box(0.62, 0.05, 0.76, 0, 1.03, 0.02), lid],
    [box(0.5, 0.04, 0.04, 0, 1.0, -0.4), 0x2a2c2e],
    [new THREE.CylinderGeometry(0.1, 0.1, 0.05, 10).rotateZ(Math.PI / 2).translate(-0.24, 0.1, -0.33), 0x1d1d1d],
    [new THREE.CylinderGeometry(0.1, 0.1, 0.05, 10).rotateZ(Math.PI / 2).translate(0.24, 0.1, -0.33), 0x1d1d1d],
  ]);
}

/** A metal mailbox on a post, the slot facing +z (the street). */
export function mailboxGeometry() {
  return assemble([
    [box(0.06, 1.05, 0.06), 0x55585a],
    [box(0.36, 0.42, 0.18, 0, 1.0, 0), 0x6e7a5f],
    [box(0.38, 0.04, 0.22, 0, 1.42, 0), 0x50584a],
    [box(0.24, 0.025, 0.01, 0, 1.3, 0.095), 0x1e1e1e],
  ]);
}

/** A stack of split firewood under a small lean-to roof, 2.4 m long along x. */
export function woodpileGeometry() {
  const parts = [];
  const rows = 6;
  const perRow = 13;
  for (let row = 0; row < rows; row++) {
    for (let k = 0; k < perRow; k++) {
      const x = -1.1 + (k + (row % 2) * 0.5) * (2.2 / perRow);
      if (x > 1.12) continue;
      const shade = [0x8a6a45, 0x9b7a50, 0x7a5c3c, 0xa88a5e][(row * 7 + k * 3) % 4];
      // Logs seen end-on from the front: three-sided prisms of split wood.
      const log = new THREE.CylinderGeometry(0.085, 0.085, 0.55, 3).rotateX(Math.PI / 2).rotateZ((k * 1.7 + row) % 3)
        .translate(x, 0.12 + row * 0.15, 0);
      parts.push([log, shade]);
    }
  }
  parts.push([box(0.08, 1.25, 0.08, -1.2, 0, -0.25), 0x5a4532]);
  parts.push([box(0.08, 1.25, 0.08, 1.2, 0, -0.25), 0x5a4532]);
  parts.push([box(0.08, 1.05, 0.08, -1.2, 0, 0.3), 0x5a4532]);
  parts.push([box(0.08, 1.05, 0.08, 1.2, 0, 0.3), 0x5a4532]);
  parts.push([box(2.6, 0.04, 0.9, 0, 1.17, 0).rotateX(-0.22).translate(0, 0.0, 0.03), 0x4b4f52]);
  return assemble(parts);
}

/** A park or garden bench: two concrete or cast legs, a slatted wooden seat and back. */
export function benchGeometry() {
  const wood = 0x8a6542;
  const parts = [
    [box(0.08, 0.42, 0.5, -0.8, 0, 0), 0x3b3d3f],
    [box(0.08, 0.42, 0.5, 0.8, 0, 0), 0x3b3d3f],
    [box(0.08, 0.5, 0.06, -0.8, 0.42, -0.24), 0x3b3d3f],
    [box(0.08, 0.5, 0.06, 0.8, 0.42, -0.24), 0x3b3d3f],
  ];
  for (let k = 0; k < 3; k++) parts.push([box(1.8, 0.04, 0.12, 0, 0.42, 0.17 - k * 0.15), wood]);
  for (let k = 0; k < 2; k++) parts.push([box(1.8, 0.11, 0.035, 0, 0.6 + k * 0.17, -0.26), wood]);
  return assemble(parts);
}

/** A small litter bin on a post. */
export function litterBinGeometry() {
  return assemble([
    [box(0.07, 0.55, 0.07), 0x3b3d3f],
    [new THREE.CylinderGeometry(0.2, 0.18, 0.5, 12, 1, true).translate(0, 0.75, 0.12), 0x2f5a3a],
    [new THREE.CylinderGeometry(0.18, 0.18, 0.02, 12).translate(0, 0.51, 0.12), 0x2f5a3a],
  ]);
}

/** A round hay bale lying on its side (1.5 m across, 1.2 m wide); `wrapped` in white film. */
export function baleGeometry(wrapped) {
  const body = new THREE.CylinderGeometry(0.75, 0.75, 1.2, 16).rotateZ(Math.PI / 2).translate(0, 0.72, 0);
  return assemble([[body, wrapped ? 0xe8ebe6 : 0xc9ab62]]);
}

/** A wooden hunting stand (ambona): four tall legs, a cabin with a roof, a ladder at the back. */
export function huntingStandGeometry() {
  const wood = 0x6b5640;
  const dark = 0x4e3f30;
  const parts = [];
  for (const [x, z] of [[-0.8, -0.8], [0.8, -0.8], [-0.8, 0.8], [0.8, 0.8]]) {
    parts.push([new THREE.CylinderGeometry(0.07, 0.09, 4, 6).translate(x * 1.05, 2, z * 1.05), dark]);
  }
  parts.push([box(1.8, 0.08, 1.8, 0, 3.9, 0), wood]);
  // Cabin walls with a shooting window at the front (+z).
  parts.push([box(1.7, 1.1, 0.06, 0, 3.98, -0.85), wood]);
  parts.push([box(0.06, 1.1, 1.7, -0.85, 3.98, 0), wood]);
  parts.push([box(0.06, 1.1, 1.7, 0.85, 3.98, 0), wood]);
  parts.push([box(1.7, 0.7, 0.06, 0, 3.98, 0.85), wood]);
  parts.push([box(1.7, 0.25, 0.06, 0, 4.85, 0.85), wood]);
  parts.push([box(2.1, 0.06, 2.1, 0, 5.12, 0).rotateX(0.18).translate(0, 0, -0.1), 0x3d3a36]);
  // Ladder leaning from the ground (z = −1.95) to the cabin floor at the back (z = −0.9).
  const lean = Math.atan2(1.05, 3.9);
  for (const x of [-0.28, 0.28]) {
    parts.push([new THREE.BoxGeometry(0.06, Math.hypot(1.05, 3.9), 0.06).rotateX(lean).translate(x, 1.95, -1.425), dark]);
  }
  for (let k = 0; k < 9; k++) {
    const y = 0.35 + k * 0.4;
    parts.push([box(0.6, 0.04, 0.05, 0, y, -1.95 + y * (1.05 / 3.9)), dark]);
  }
  return assemble(parts);
}
