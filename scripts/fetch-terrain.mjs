import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detailRects, fillGaps, localToGeo, readTiff, toCs92 } from "./terrain-data.mjs";

// Usage: npm run fetch-terrain
// Downloads the GUGiK digital terrain model (NMT, from LIDAR: bare ground, no trees, buildings
// or bridge decks) for the map area and writes public/world-data/terrain.json with:
// - terrain.bin: a 10 m grid over the whole map (6 × 6 km pieces at 10 m),
// - terrain-detail.bin: 1 m patches around bridges, tunnels and interchange ramps, where
//   embankments, cuttings and river channels are narrower than the 10 m grid.
// Downloads are cached in .terrain-cache/.
const SERVICE = "https://mapy.geoportal.gov.pl/wss/service/PZGIK/NMT/GRID1/WCS/DigitalTerrainModelFormatTIFF";
const COVERAGE = "DTM_PL-KRON86-NH_TIFF";
const RESOLUTION = 10;
const CHUNK = 6000;
const DETAIL_RESOLUTION = 1;
const DETAIL_CHUNK = 1000;
const MARGIN = 150;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const worldDir = path.join(root, "public", "world-data");
const cacheDir = path.join(root, ".terrain-cache");

const base = JSON.parse(await fs.readFile(path.join(worldDir, "base.json"), "utf8"));
const { origin, bounds } = base;
const project = (x, z) => {
  const geo = localToGeo(origin, x, z);
  return toCs92(geo.lon, geo.lat);
};
const toLocal = (lon, lat) => ({
  x: (lon - origin.lon) * 111320 * Math.cos((origin.lat * Math.PI) / 180),
  z: (origin.lat - lat) * 111320,
});
await fs.mkdir(cacheDir, { recursive: true });
let downloaded = 0;

/** EPSG:2180 extent of a local rectangle (edges sampled: the projection bends them). */
function projectedExtent(x0, z0, x1, z1, resolution) {
  let minE = Infinity;
  let maxE = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  for (let k = 0; k <= 20; k++) {
    for (const [u, v] of [[k / 20, 0], [k / 20, 1], [0, k / 20], [1, k / 20]]) {
      const { easting, northing } = project(x0 + u * (x1 - x0), z0 + v * (z1 - z0));
      minE = Math.min(minE, easting);
      maxE = Math.max(maxE, easting);
      minN = Math.min(minN, northing);
      maxN = Math.max(maxN, northing);
    }
  }
  const pad = resolution * 5;
  return {
    minE: Math.floor((minE - pad) / resolution) * resolution,
    minN: Math.floor((minN - pad) / resolution) * resolution,
    maxE: Math.ceil((maxE + pad) / resolution) * resolution,
    maxN: Math.ceil((maxN + pad) / resolution) * resolution,
  };
}

/** One GetCoverage piece, from the cache or the service (retried). */
async function fetchPiece(e, n, e1, n1, resolution) {
  const w = Math.round((e1 - e) / resolution);
  const h = Math.round((n1 - n) / resolution);
  const file = path.join(cacheDir, `nmt_${e}_${n}_${w}x${h}_${resolution}m.tif`);
  let buffer;
  try {
    buffer = await fs.readFile(file);
  } catch {
    const url = `${SERVICE}?SERVICE=WCS&VERSION=1.0.0&REQUEST=GetCoverage&COVERAGE=${COVERAGE}&CRS=EPSG:2180` +
      `&BBOX=${e},${n},${e1},${n1}&WIDTH=${w}&HEIGHT=${h}&FORMAT=image/tiff&INTERPOLATION=bilinear`;
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (!/tiff/.test(response.headers.get("content-type") ?? "")) throw new Error(await response.text());
        buffer = Buffer.from(await response.arrayBuffer());
        break;
      } catch (error) {
        if (attempt >= 6) throw new Error(`Nie udało się pobrać fragmentu NMT ${e},${n}: ${error.message}`);
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
    await fs.writeFile(file, buffer);
    downloaded += buffer.length;
  }
  const tiff = readTiff(buffer);
  if (tiff.width !== w || tiff.height !== h) throw new Error(`Nieoczekiwany rozmiar fragmentu: ${tiff.width}×${tiff.height}`);
  return { tiff, w, h };
}

/**
 * Mosaic of the model over a projected extent, downloaded in `chunk` pieces; returns a
 * bilinear sampler by easting / northing (pixel centres at min + (i + 0.5)·resolution).
 */
async function mosaicOf(extent, resolution, chunk, label) {
  const { minE, minN, maxE, maxN } = extent;
  const width = Math.round((maxE - minE) / resolution);
  const height = Math.round((maxN - minN) / resolution);
  const mosaic = new Float32Array(width * height).fill(NaN);
  const pieces = [];
  for (let e = minE; e < maxE; e += chunk) {
    for (let n = minN; n < maxN; n += chunk) pieces.push({ e, n, e1: Math.min(e + chunk, maxE), n1: Math.min(n + chunk, maxN) });
  }
  for (const [index, piece] of pieces.entries()) {
    const { tiff, w, h } = await fetchPiece(piece.e, piece.n, piece.e1, piece.n1, resolution);
    // Mosaic rows run south → north (row 0 at minN); TIFF rows run north → south.
    const column0 = Math.round((piece.e - minE) / resolution);
    const row0 = Math.round((piece.n - minN) / resolution);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let value = tiff.data[y * w + x];
        if (!Number.isFinite(value) || value < -100 || value > 3000 || (tiff.noData !== null && value === tiff.noData)) value = NaN;
        mosaic[(row0 + (h - 1 - y)) * width + column0 + x] = value;
      }
    }
    process.stdout.write(`\r${label}: ${index + 1}/${pieces.length} (${(downloaded / 1048576).toFixed(1)} MB pobrano)`);
  }
  console.log();
  const missing = fillGaps(mosaic, width, height);
  if (missing) console.warn(`Uwaga: ${missing} próbek bez danych.`);
  return (easting, northing) => {
    const fx = Math.min(width - 1.001, Math.max(0, (easting - minE) / resolution - 0.5));
    const fy = Math.min(height - 1.001, Math.max(0, (northing - minN) / resolution - 0.5));
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const at = (x, y) => mosaic[y * width + x];
    const top = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * tx;
    const bottom = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * tx;
    return top + (bottom - top) * ty;
  };
}

/** Samples `sampler` on a local grid into Int16 centimetres relative to `baseHeight`. */
function sampleGrid(sampler, x0, z0, width, height, cell, baseHeight, target, offset = 0) {
  let low = Infinity;
  let high = -Infinity;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const { easting, northing } = project(x0 + column * cell, z0 + row * cell);
      const value = sampler(easting, northing);
      low = Math.min(low, value);
      high = Math.max(high, value);
      target[offset + row * width + column] = Math.round((value - baseHeight) * 100);
    }
  }
  return { low, high };
}

// --- 10 m grid over the whole map ----------------------------------------------------------
const cell = RESOLUTION;
const x0 = Math.floor((bounds.minX - MARGIN) / cell) * cell;
const z0 = Math.floor((bounds.minZ - MARGIN) / cell) * cell;
const width = Math.ceil((bounds.maxX + MARGIN - x0) / cell) + 1;
const height = Math.ceil((bounds.maxZ + MARGIN - z0) / cell) + 1;
console.log(`Siatka ${width} × ${height} (${cell} m).`);
const coarse = await mosaicOf(projectedExtent(x0, z0, x0 + (width - 1) * cell, z0 + (height - 1) * cell, RESOLUTION), RESOLUTION, CHUNK, "NMT 10 m");
const originPoint = project(0, 0);
const baseHeight = Math.round(coarse(originPoint.easting, originPoint.northing) * 100) / 100;
const grid = new Int16Array(width * height);
const { low, high } = sampleGrid(coarse, x0, z0, width, height, cell, baseHeight, grid);
await fs.writeFile(path.join(worldDir, "terrain.bin"), Buffer.from(grid.buffer));

// --- 1 m patches around bridges, tunnels and ramps -------------------------------------------
const rects = detailRects(base.ways ?? [], toLocal);
const patches = [];
let samples = 0;
for (const rect of rects) {
  const patch = { x0: rect.x0, z0: rect.z0, width: rect.x1 - rect.x0 + 1, height: rect.z1 - rect.z0 + 1, offset: samples };
  samples += patch.width * patch.height;
  patches.push(patch);
}
const detail = new Int16Array(samples);
for (const [index, patch] of patches.entries()) {
  const extent = projectedExtent(patch.x0, patch.z0, patch.x0 + patch.width - 1, patch.z0 + patch.height - 1, DETAIL_RESOLUTION);
  const sampler = await mosaicOf(extent, DETAIL_RESOLUTION, DETAIL_CHUNK, `NMT 1 m, wycinek ${index + 1}/${patches.length}`);
  sampleGrid(sampler, patch.x0, patch.z0, patch.width, patch.height, DETAIL_RESOLUTION, baseHeight, detail, patch.offset);
}
if (patches.length) await fs.writeFile(path.join(worldDir, "terrain-detail.bin"), Buffer.from(detail.buffer));
else await fs.rm(path.join(worldDir, "terrain-detail.bin"), { force: true });

await fs.writeFile(path.join(worldDir, "terrain.json"), JSON.stringify({
  source: "GUGiK, Numeryczny Model Terenu (NMT, PL-KRON86-NH), usługa WCS",
  license: "Dane GUGiK udostępniane bezpłatnie (art. 40a ustawy Prawo geodezyjne i kartograficzne)",
  cellSize: cell,
  x0,
  z0,
  width,
  height,
  // Game height 0 = baseHeight m n.p.m. (the terrain at the map origin); samples are int16 cm.
  baseHeight,
  scale: 0.01,
  file: "terrain.bin",
  // 1 m patches (local x0/z0 of the first sample, size in samples, offset into the file).
  detail: patches.length ? { cellSize: DETAIL_RESOLUTION, file: "terrain-detail.bin", patches } : null,
}, null, 2));
console.log(`Zapisano terrain.bin: ${width} × ${height}, wysokości ${low.toFixed(1)}–${high.toFixed(1)} m n.p.m., 0 = ${baseHeight} m.`);
console.log(`Zapisano terrain-detail.bin: ${patches.length} wycinków 1 m, ${(samples / 1e6).toFixed(2)} mln próbek.`);
