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

export const FLAT_TERRAIN = createTerrain(null, null);

// The 1 m patches blend into the 10 m grid over this many metres inside their border.
const DETAIL_FEATHER = 12;
// Decks (and embankment fills) are looked up through a grid of this cell size (m).
const BRIDGE_CELL = 32;
// A restored embankment slopes down to the ground over this many metres beside its crown.
const FILL_SLOPE = 6;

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
      return coarse + (fine - coarse) * smoothstep(0, DETAIL_FEATHER, border);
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
    };
  }

  // --- embankments over underpasses ----------------------------------------------------------
  // The terrain model has bridges removed, including the short ones that carry a road over an
  // underpass (OSM: the way beneath is a tunnel): the road above would dip into a pit. Fills
  // restore the embankment crown (`halfWidth` either side) with slopes beside it.
  const fillGrid = new Map();

  /** Registers fills: { points, heights, halfWidth } along the road over each underpass. */
  function setFills(fills) {
    fillGrid.clear();
    if (flat) return;
    for (const fill of fills) {
      if (fill.points.length >= 2) addSegments(fillGrid, fill, fill.points, fill.halfWidth + FILL_SLOPE);
    }
  }

  function filledHeight(x, z, ground) {
    let height = ground;
    for (const { deck: fill, index } of fillGrid.get(`${Math.floor(x / BRIDGE_CELL)}:${Math.floor(z / BRIDGE_CELL)}`) ?? []) {
      const { distance, height: crown } = onSegment(fill, index, x, z);
      if (crown <= ground || distance > fill.halfWidth + FILL_SLOPE) continue;
      const weight = 1 - smoothstep(fill.halfWidth, fill.halfWidth + FILL_SLOPE, distance);
      height = Math.max(height, ground + (crown - ground) * weight);
    }
    return height;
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
      addSegments(bridgeGrid, deck, points, deck.reach);
    }
  }

  function cutUnderDecks(x, z, ground) {
    let height = ground;
    for (const { deck, index } of bridgeGrid.get(`${Math.floor(x / BRIDGE_CELL)}:${Math.floor(z / BRIDGE_CELL)}`) ?? []) {
      if (!deck.cuts) continue;
      // Only abreast of the deck: beyond its end the approach road is not cut.
      const { distance, height: top, cut, abreast } = onSegment(deck, index, x, z);
      if (abreast && distance <= deck.halfWidth) height = Math.min(height, top - cut);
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
 * cumulative `lengths`, raised by a parabolic crest (a vertical curve) just enough to meet
 * every `minimum` ({ at: distance along, height }), e.g. the clearance over a road beneath.
 * The crest is limited to `maxRise` metres and so that the deck is nowhere steeper than
 * `maxGrade` (the steepest point of line + parabola is at an end): where the data leave too
 * little room (a short bridge low over a road), the deck stays lower rather than turn into a
 * ramp no vehicle could take.
 */
export function deckProfile(lengths, startHeight, endHeight, minimums = [], maxRise = 12, maxGrade = Infinity) {
  const total = lengths.at(-1) || 1;
  const line = (distance) => startHeight + (endHeight - startHeight) * (distance / total);
  let rise = 0;
  for (const { at, height } of minimums) {
    const u = Math.max(0.1, Math.min(0.9, at / total));
    rise = Math.max(rise, (height - line(at)) / (4 * u * (1 - u)));
  }
  rise = Math.min(maxRise, rise, Math.max(0, (maxGrade - Math.abs(endHeight - startHeight) / total) * total / 4));
  return lengths.map((distance) => {
    const u = distance / total;
    return line(distance) + rise * 4 * u * (1 - u);
  });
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
