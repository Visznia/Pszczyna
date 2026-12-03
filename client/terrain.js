/**
 * Ground height of the game world. Heights come from the GUGiK terrain model (NMT, bare
 * ground from LIDAR), resampled to a regular grid in the local frame by
 * `npm run fetch-terrain`; without that file the world is flat (height 0 everywhere).
 *
 * Bridges are not in a bare-ground model (it runs down into the river), so `surfaceHeight`
 * lays a straight deck between the terrain at both ends of every bridge way.
 */

export const FLAT_TERRAIN = createTerrain(null, null);

/**
 * `meta` = terrain.json ({ cellSize, x0, z0, width, height, scale }), `samples` = Int16Array
 * of `width × height` heights (row = z index), or both null for a flat world.
 */
export function createTerrain(meta, samples) {
  const flat = !meta || !samples;
  const cell = meta?.cellSize ?? 10;
  const width = meta?.width ?? 0;
  const height = meta?.height ?? 0;
  const scale = meta?.scale ?? 0.01;

  function heightAt(x, z) {
    if (flat) return 0;
    const fx = Math.min(width - 1, Math.max(0, (x - meta.x0) / cell));
    const fz = Math.min(height - 1, Math.max(0, (z - meta.z0) / cell));
    const ix = Math.min(width - 2, Math.floor(fx));
    const iz = Math.min(height - 2, Math.floor(fz));
    const tx = fx - ix;
    const tz = fz - iz;
    const index = iz * width + ix;
    const top = samples[index] + (samples[index + 1] - samples[index]) * tx;
    const bottom = samples[index + width] + (samples[index + width + 1] - samples[index + width]) * tx;
    return (top + (bottom - top) * tz) * scale;
  }

  // --- bridges -------------------------------------------------------------------------
  const BRIDGE_CELL = 64;
  const bridgeGrid = new Map();

  /**
   * Registers bridge decks: `points` (local {x, z}) of each bridge way and its half width.
   * The deck runs straight between the ground just beyond both ends.
   */
  function setBridges(bridges) {
    bridgeGrid.clear();
    if (flat) return;
    for (const { points, halfWidth } of bridges) {
      if (points.length < 2) continue;
      const lengths = [0];
      for (let index = 1; index < points.length; index++) {
        lengths.push(lengths[index - 1] + Math.hypot(points[index].x - points[index - 1].x, points[index].z - points[index - 1].z));
      }
      const total = lengths.at(-1);
      if (total < 1) continue;
      const startHeight = heightAt(points[0].x, points[0].z);
      const endHeight = heightAt(points.at(-1).x, points.at(-1).z);
      const deck = { points, lengths, total, startHeight, endHeight, reach: halfWidth + 1.5 };
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1];
        const b = points[index];
        const segment = { deck, index };
        for (let gx = Math.floor((Math.min(a.x, b.x) - deck.reach) / BRIDGE_CELL); gx <= Math.floor((Math.max(a.x, b.x) + deck.reach) / BRIDGE_CELL); gx++) {
          for (let gz = Math.floor((Math.min(a.z, b.z) - deck.reach) / BRIDGE_CELL); gz <= Math.floor((Math.max(a.z, b.z) + deck.reach) / BRIDGE_CELL); gz++) {
            const key = `${gx}:${gz}`;
            if (!bridgeGrid.has(key)) bridgeGrid.set(key, []);
            bridgeGrid.get(key).push(segment);
          }
        }
      }
    }
  }

  /** Deck height of a bridge passing over (x, z), or null. */
  function bridgeHeightAt(x, z) {
    let best = null;
    for (const { deck, index } of bridgeGrid.get(`${Math.floor(x / BRIDGE_CELL)}:${Math.floor(z / BRIDGE_CELL)}`) ?? []) {
      const a = deck.points[index - 1];
      const b = deck.points[index];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const lengthSquared = dx * dx + dz * dz;
      const t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / lengthSquared)) : 0;
      const distance = Math.hypot(x - a.x - dx * t, z - a.z - dz * t);
      if (distance > deck.reach) continue;
      const along = (deck.lengths[index - 1] + (deck.lengths[index] - deck.lengths[index - 1]) * t) / deck.total;
      const value = deck.startHeight + (deck.endHeight - deck.startHeight) * along;
      if (best === null || value > best) best = value;
    }
    return best;
  }

  /** Height of what one drives or walks on: a bridge deck where there is one, else the ground. */
  function surfaceHeight(x, z) {
    const bridge = bridgeGrid.size ? bridgeHeightAt(x, z) : null;
    return bridge ?? heightAt(x, z);
  }

  return { flat, meta, heightAt, surfaceHeight, bridgeHeightAt, setBridges };
}

/** Loads terrain.json / terrain.bin next to `baseUrl`; a flat terrain when they are missing. */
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
    return createTerrain(meta, samples);
  } catch (error) {
    console.warn("Brak danych wysokościowych, teren płaski:", error);
    return createTerrain(null, null);
  }
}
