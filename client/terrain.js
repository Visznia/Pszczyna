/**
 * Ground height of the game world. Heights come from the GUGiK terrain model (NMT, bare
 * ground from LIDAR), resampled by `npm run fetch-terrain` to a 10 m grid in the local frame,
 * with 1 m patches around bridges, tunnels and interchange ramps (embankments and cuttings are
 * narrower than 10 m). Without those files the world is flat (height 0 everywhere).
 *
 * Bridge decks are not in a bare-ground model (it runs down to whatever passes beneath), so
 * decks are registered separately (`setBridges`): each with its own height profile and layer.
 * Likewise the embankment over an underpass is restored (`setFills`).
 */

import { tunable } from "./tuning.js";

export const FLAT_TERRAIN = createTerrain(null, null);

/** game.json "terrain": blending of the elevation data under roads, decks and embankments (m). */
const TERRAIN = tunable("terrain", {
  // The 1 m patches blend into the 10 m grid over this many metres inside their border.
  detailFeather: 12,
  // A restored embankment slopes down to the ground over this many metres beside its crown.
  fillSlope: 6,
  // Ground lowered under a deck (cuts) eases back to the model over this many metres beside it,
  // so a road passing beneath has no step at the deck edge.
  cutFeather: 4,
  // Micro-relief of natural ground (GameWorld.reliefAt): bumps laid over the terrain model away
  // from ways. Octaves are [wavelength m, weight]; the sum peaks at ±amplitude. Within
  // `clearance` m of a way's edge the ground stays the model and the relief grows over `fade` m.
  // Ground layers that carry it are split to at most `step` m (paved ones never carry it). `bump` (0–1) is the strength of
  // the finer, shading-only bumps in the ground shader; `furrows` that of field rows.
  relief: {
    enabled: true,
    amplitude: 0.35,
    octaves: [[31, 0.55], [13, 0.3], [6, 0.15]],
    clearance: 2.5,
    fade: 6,
    step: 4,
    bump: 0.5,
    furrows: 0.6,
    // Paved land use stays flat inside (the relief fades in outside its edge).
    smoothAreaKinds: new Set(["parking", "plaza", "retail", "commercial", "industrial", "construction", "farmyard", "playground"]),
  },
});
export const RELIEF = TERRAIN.relief;
// Decks (and embankment fills) are looked up through a grid of this cell size (m).
const BRIDGE_CELL = 32;


function reliefHash(x, z) {
  const value = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
  return value - Math.floor(value);
}

function reliefNoise(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = reliefHash(ix, iz);
  const b = reliefHash(ix + 1, iz);
  const c = reliefHash(ix, iz + 1);
  const d = reliefHash(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

/** Unmasked micro-relief (m) at (x, z), in [-amplitude, amplitude]; deterministic. */
export function groundRelief(x, z) {
  if (!RELIEF.enabled || !(RELIEF.amplitude > 0)) return 0;
  let sum = 0;
  let weights = 0;
  RELIEF.octaves.forEach(([wavelength, weight], index) => {
    // Each octave is shifted so their lattices do not line up.
    sum += (reliefNoise(x / wavelength + index * 17.13, z / wavelength - index * 9.71) * 2 - 1) * weight;
    weights += weight;
  });
  return weights > 0 ? (sum / weights) * RELIEF.amplitude : 0;
}

function smoothstep(edge0, edge1, value) {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * `meta` = terrain.json ({ cellSize, x0, z0, width, height, scale, detail }), `samples` =
 * Int16Array of `width × height` heights (row = z index), `detailSamples` = the patches of
 * `meta.detail` one after another; meta and samples null for a flat world.
 */
export function createTerrain(meta, samples, detailSamples = null) {
  const flat = !meta || !samples;
  const cell = meta?.cellSize ?? 10;
  const width = meta?.width ?? 0;
  const height = meta?.height ?? 0;
  const scale = meta?.scale ?? 0.01;
  const detailCell = meta?.detail?.cellSize ?? 1;
  const patches = !flat && detailSamples ? (meta.detail?.patches ?? []).map((patch) => ({
    ...patch,
    x1: patch.x0 + (patch.width - 1) * detailCell,
    z1: patch.z0 + (patch.height - 1) * detailCell,
  })) : [];

  function gridHeight(data, offset, columns, rows, fx, fz) {
    fx = Math.min(columns - 1, Math.max(0, fx));
    fz = Math.min(rows - 1, Math.max(0, fz));
    const ix = Math.min(columns - 2, Math.floor(fx));
    const iz = Math.min(rows - 2, Math.floor(fz));
    const tx = fx - ix;
    const tz = fz - iz;
    const index = offset + iz * columns + ix;
    const top = data[index] + (data[index + 1] - data[index]) * tx;
    const bottom = data[index + columns] + (data[index + columns + 1] - data[index + columns]) * tx;
    return (top + (bottom - top) * tz) * scale;
  }

  /** The 10 m model alone. */
  function coarseHeightAt(x, z) {
    if (flat) return 0;
    return gridHeight(samples, 0, width, height, (x - meta.x0) / cell, (z - meta.z0) / cell);
  }

  function modelHeightAt(x, z) {
    const coarse = coarseHeightAt(x, z);
    for (const patch of patches) {
      if (x < patch.x0 || x > patch.x1 || z < patch.z0 || z > patch.z1) continue;
      const fine = gridHeight(detailSamples, patch.offset, patch.width, patch.height, (x - patch.x0) / detailCell, (z - patch.z0) / detailCell);
      const border = Math.min(x - patch.x0, patch.x1 - x, z - patch.z0, patch.z1 - z);
      return coarse + (fine - coarse) * smoothstep(0, TERRAIN.detailFeather, border);
    }
    return coarse;
  }

  function heightAt(x, z) {
    if (flat) return 0;
    const ground = modelHeightAt(x, z);
    const filled = fillGrid.size ? filledHeight(x, z, ground) : ground;
    return bridgeGrid.size ? cutUnderDecks(x, z, filled) : filled;
  }

  /** Whether any 1 m patch overlaps the rectangle ({ minX, maxX, minZ, maxZ }). */
  function hasDetail(rect) {
    return patches.some((patch) => patch.x0 < rect.maxX && patch.x1 > rect.minX && patch.z0 < rect.maxZ && patch.z1 > rect.minZ);
  }

  // --- grids of line segments -------------------------------------------------------------
  function addSegments(grid, item, points, reach) {
    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1];
      const b = points[index];
      const segment = { deck: item, index };
      for (let gx = Math.floor((Math.min(a.x, b.x) - reach) / BRIDGE_CELL); gx <= Math.floor((Math.max(a.x, b.x) + reach) / BRIDGE_CELL); gx++) {
        for (let gz = Math.floor((Math.min(a.z, b.z) - reach) / BRIDGE_CELL); gz <= Math.floor((Math.max(a.z, b.z) + reach) / BRIDGE_CELL); gz++) {
          const key = `${gx}:${gz}`;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(segment);
        }
      }
    }
  }

  /** Distance from (x, z) to segment `index` of `item.points` and the height there. */
  function onSegment(item, index, x, z) {
    const a = item.points[index - 1];
    const b = item.points[index];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lengthSquared = dx * dx + dz * dz;
    const along = lengthSquared > 0 ? ((x - a.x) * dx + (z - a.z) * dz) / lengthSquared : 0;
    const t = Math.max(0, Math.min(1, along));
    const cut = item.cuts ? item.cuts[index - 1] + (item.cuts[index] - item.cuts[index - 1]) * t : 0;
    return {
      distance: Math.hypot(x - a.x - dx * t, z - a.z - dz * t),
      height: item.heights[index - 1] + (item.heights[index] - item.heights[index - 1]) * t,
      cut,
      // Whether (x, z) lies abreast of the segment (not beyond one of its ends).
      abreast: along >= -0.02 && along <= 1.02,
      before: along < 0,
    };
  }

  // --- embankments and cuttings -------------------------------------------------------------
  // The terrain model has bridges removed, including the short ones that carry a road over an
  // underpass (OSM: the way beneath is a tunnel): the road above would dip into a pit. Fills
  // restore the embankment crown (`halfWidth` either side) with slopes beside it. A fill with
  // `lower` is a cutting instead: it only lowers the ground (a road taken down under a bridge
  // too low for it). `slope` (m) overrides the width of the side slopes.
  const fillGrid = new Map();

  /** Registers fills: { points, heights, halfWidth, slope?, lower?, openStart? } along a road. */
  function setFills(fills) {
    fillGrid.clear();
    if (flat) return;
    for (const fill of fills) {
      if (fill.points.length >= 2) addSegments(fillGrid, fill, fill.points, fill.halfWidth + (fill.slope ?? TERRAIN.fillSlope));
    }
  }

  function filledHeight(x, z, ground) {
    let raised = ground;
    let lowered = Infinity;
    for (const { deck: fill, index } of fillGrid.get(`${Math.floor(x / BRIDGE_CELL)}:${Math.floor(z / BRIDGE_CELL)}`) ?? []) {
      const { distance, height: crown, before } = onSegment(fill, index, x, z);
      // An approach fill begins at the bridge end: nothing of it reaches back under the deck.
      if (fill.openStart && index === 1 && before) continue;
      const slope = fill.slope ?? TERRAIN.fillSlope;
      if (distance > fill.halfWidth + slope || (fill.lower ? crown >= ground : crown <= ground)) continue;
      const weight = 1 - smoothstep(fill.halfWidth, fill.halfWidth + slope, distance);
      const height = ground + (crown - ground) * weight;
      if (fill.lower) lowered = Math.min(lowered, height);
      else raised = Math.max(raised, height);
    }
    return Math.min(raised, lowered);
  }

  // --- bridges -------------------------------------------------------------------------
  const bridgeGrid = new Map();

  /**
   * Registers bridge decks: `points` (local {x, z}) of each bridge way with the deck height
   * at each point (`heights`), the half width it covers and its `layer`. Optional `cuts`
   * (per point): the ground under the deck is kept at least this far below it, so the model's
   * remains of an abutment or embankment do not poke through the deck (0 where the deck
   * meets the ground at its ends).
   */
  function setBridges(bridges) {
    bridgeGrid.clear();
    if (flat) return;
    for (const bridge of bridges) {
      const { points, heights, halfWidth, layer = 1, cuts = null } = bridge;
      if (points.length < 2) continue;
      const deck = { points, heights, cuts, layer, halfWidth, reach: halfWidth + 1, way: bridge.way ?? null };
      addSegments(bridgeGrid, deck, points, Math.max(deck.reach, cuts ? halfWidth + TERRAIN.cutFeather : 0));
    }
  }

  function cutUnderDecks(x, z, ground) {
    let height = ground;
    for (const { deck, index } of bridgeGrid.get(`${Math.floor(x / BRIDGE_CELL)}:${Math.floor(z / BRIDGE_CELL)}`) ?? []) {
      if (!deck.cuts) continue;
      // Only abreast of the deck: beyond its end the approach road is not cut.
      const { distance, height: top, cut, abreast } = onSegment(deck, index, x, z);
      if (!abreast || distance >= deck.halfWidth + TERRAIN.cutFeather || top - cut >= ground) continue;
      const weight = 1 - smoothstep(deck.halfWidth, deck.halfWidth + TERRAIN.cutFeather, distance);
      height = Math.min(height, ground + (top - cut - ground) * weight);
    }
    return height;
  }

  /**
   * Deck height over (x, z): of the nearest deck in reach (of `layer` only, when given; of
   * the highest layer otherwise), or null.
   */
  function bridgeHeightAt(x, z, layer = null) {
    let best = null;
    for (const { deck, index } of bridgeGrid.get(`${Math.floor(x / BRIDGE_CELL)}:${Math.floor(z / BRIDGE_CELL)}`) ?? []) {
      if (layer !== null && deck.layer !== layer) continue;
      const { distance, height } = onSegment(deck, index, x, z);
      if (distance > deck.reach) continue;
      const better = !best || (deck.layer !== best.layer ? deck.layer > best.layer : distance < best.distance);
      if (better) best = { distance, layer: deck.layer, height };
    }
    return best ? best.height : null;
  }

  /** Height of the top surface: the highest bridge deck where there is one, else the ground. */
  function surfaceHeight(x, z) {
    const bridge = bridgeGrid.size ? bridgeHeightAt(x, z) : null;
    return bridge ?? heightAt(x, z);
  }

  return { flat, meta, heightAt, coarseHeightAt, hasDetail, surfaceHeight, bridgeHeightAt, setBridges, setFills };
}

/**
 * Deck heights along a bridge way: a straight line from `startHeight` to `endHeight` over the
 * cumulative `lengths`, raised just enough to meet every `minimum` ({ at: distance along,
 * height, halfSpan? }), e.g. the clearance over a road beneath.
 *
 * Where it fits, the raise is one parabolic crest (a vertical curve) over the whole deck. The
 * crest is limited to `maxRise` metres and so that the deck is nowhere steeper than `maxGrade`
 * (the steepest point of line + parabola is at an end). When the parabola cannot make it (a
 * crossing near one end, a short or steep deck), the deck instead climbs from both ends at
 * the grade limit to a level stretch over each crossing (`halfSpan` either side), with the
 * corners rounded off: that clears much more than the parabola could. Where the data leave
 * too little room even so, the deck stays lower rather than turn into a ramp no vehicle could
 * take (the caller lowers what passes beneath, see GameWorld.clearanceCuttings).
 */
export function deckProfile(lengths, startHeight, endHeight, minimums = [], maxRise = 12, maxGrade = Infinity) {
  const total = lengths.at(-1) || 1;
  const line = (distance) => startHeight + (endHeight - startHeight) * (distance / total);
  const lineGrade = Math.abs(endHeight - startHeight) / total;
  let rise = 0;
  for (const { at, height } of minimums) {
    const u = Math.max(0.1, Math.min(0.9, at / total));
    rise = Math.max(rise, (height - line(at)) / (4 * u * (1 - u)));
  }
  const gradeRoom = Math.max(0, (maxGrade - lineGrade) * total / 4);
  const parabola = (limit) => lengths.map((distance) => {
    const u = distance / total;
    return line(distance) + limit * 4 * u * (1 - u);
  });
  if (rise <= Math.min(maxRise, gradeRoom) + 1e-9 || !Number.isFinite(maxGrade)) {
    return parabola(Math.min(maxRise, rise, gradeRoom));
  }
  // Grade-limited ramps up to level stretches over the crossings. The ramps use a little less
  // than the limit, leaving room for the rounding.
  const ramp = maxGrade * 0.85;
  const envelope = lengths.map((distance) => {
    let need = -Infinity;
    for (const { at, height, halfSpan = 4 } of minimums) {
      need = Math.max(need, height - ramp * Math.max(0, Math.abs(distance - at) - halfSpan));
    }
    const reachable = Math.min(startHeight + ramp * distance, endHeight + ramp * (total - distance));
    return Math.max(line(distance), Math.min(need, reachable, line(distance) + maxRise));
  });
  // Round the corners (vertical curves): a few passes of a short moving average, ends fixed.
  let heights = envelope;
  const radius = 10;
  for (let pass = 0; pass < 3; pass++) {
    heights = heights.map((height, index) => {
      if (index === 0 || index === heights.length - 1) return height;
      let sum = 0;
      let weights = 0;
      for (let k = index; k >= 0 && lengths[index] - lengths[k] <= radius; k--) {
        const weight = 1 - (lengths[index] - lengths[k]) / (radius + 1e-9);
        sum += heights[k] * weight;
        weights += weight;
      }
      for (let k = index + 1; k < heights.length && lengths[k] - lengths[index] <= radius; k++) {
        const weight = 1 - (lengths[k] - lengths[index]) / (radius + 1e-9);
        sum += heights[k] * weight;
        weights += weight;
      }
      return sum / weights;
    });
  }
  // The parabola may still be the better deck in places (never lower than what it gives).
  const fallback = parabola(Math.min(maxRise, rise, gradeRoom));
  return heights.map((height, index) => Math.max(height, fallback[index]));
}

/** Loads terrain.json / terrain.bin (+ the 1 m patches) next to `baseUrl`; flat when missing. */
export async function loadTerrain(baseUrl) {
  try {
    const metaUrl = new URL("terrain.json", baseUrl);
    const metaResponse = await fetch(metaUrl);
    if (!metaResponse.ok) return createTerrain(null, null);
    const meta = await metaResponse.json();
    const binary = await fetch(new URL(meta.file ?? "terrain.bin", metaUrl));
    if (!binary.ok) return createTerrain(null, null);
    const samples = new Int16Array(await binary.arrayBuffer());
    if (samples.length !== meta.width * meta.height) throw new Error("Nieprawidłowy rozmiar terrain.bin");
    let detail = null;
    if (meta.detail?.patches?.length) {
      const response = await fetch(new URL(meta.detail.file, metaUrl));
      if (response.ok) {
        detail = new Int16Array(await response.arrayBuffer());
        const expected = meta.detail.patches.reduce((sum, patch) => sum + patch.width * patch.height, 0);
        if (detail.length !== expected) {
          console.warn("Nieprawidłowy rozmiar terrain-detail.bin, pomijam wycinki 1 m");
          detail = null;
        }
      }
    }
    return createTerrain(meta, samples, detail);
  } catch (error) {
    console.warn("Brak danych wysokościowych, teren płaski:", error);
    return createTerrain(null, null);
  }
}
