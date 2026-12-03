import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fillGaps, localToGeo, readTiff, toCs92 } from "./terrain-data.mjs";

// Usage: npm run fetch-terrain
// Downloads the GUGiK digital terrain model (NMT, from LIDAR: bare ground, no trees or
// buildings) for the map area in 6 × 6 km pieces at 10 m, caches them in .terrain-cache/ and
// writes public/world-data/terrain.json + terrain.bin: a 10 m grid in the game's local frame.
const SERVICE = "https://mapy.geoportal.gov.pl/wss/service/PZGIK/NMT/GRID1/WCS/DigitalTerrainModelFormatTIFF";
const COVERAGE = "DTM_PL-KRON86-NH_TIFF";
const RESOLUTION = 10;
const CHUNK = 6000;
const MARGIN = 150;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const worldDir = path.join(root, "public", "world-data");
const cacheDir = path.join(root, ".terrain-cache");

const base = JSON.parse(await fs.readFile(path.join(worldDir, "base.json"), "utf8"));
const { origin, bounds } = base;
const cell = RESOLUTION;
const x0 = Math.floor((bounds.minX - MARGIN) / cell) * cell;
const z0 = Math.floor((bounds.minZ - MARGIN) / cell) * cell;
const width = Math.ceil((bounds.maxX + MARGIN - x0) / cell) + 1;
const height = Math.ceil((bounds.maxZ + MARGIN - z0) / cell) + 1;

// Extent of the grid in EPSG:2180 (edges sampled, the projection bends them slightly).
let minE = Infinity;
let maxE = -Infinity;
let minN = Infinity;
let maxN = -Infinity;
for (let k = 0; k <= 20; k++) {
  for (const [u, v] of [[k / 20, 0], [k / 20, 1], [0, k / 20], [1, k / 20]]) {
    const geo = localToGeo(origin, x0 + u * (width - 1) * cell, z0 + v * (height - 1) * cell);
    const { easting, northing } = toCs92(geo.lon, geo.lat);
    minE = Math.min(minE, easting);
    maxE = Math.max(maxE, easting);
    minN = Math.min(minN, northing);
    maxN = Math.max(maxN, northing);
  }
}
minE = Math.floor((minE - 50) / RESOLUTION) * RESOLUTION;
minN = Math.floor((minN - 50) / RESOLUTION) * RESOLUTION;
maxE = Math.ceil((maxE + 50) / RESOLUTION) * RESOLUTION;
maxN = Math.ceil((maxN + 50) / RESOLUTION) * RESOLUTION;

const mosaicWidth = Math.round((maxE - minE) / RESOLUTION);
const mosaicHeight = Math.round((maxN - minN) / RESOLUTION);
const mosaic = new Float32Array(mosaicWidth * mosaicHeight).fill(NaN);

await fs.mkdir(cacheDir, { recursive: true });
const chunks = [];
for (let e = minE; e < maxE; e += CHUNK) {
  for (let n = minN; n < maxN; n += CHUNK) chunks.push({ e, n, e1: Math.min(e + CHUNK, maxE), n1: Math.min(n + CHUNK, maxN) });
}
console.log(`Siatka ${width} × ${height} (${cell} m), ${chunks.length} fragmentów NMT do pobrania lub z pamięci podręcznej.`);

let downloaded = 0;
for (const [index, chunk] of chunks.entries()) {
  const w = Math.round((chunk.e1 - chunk.e) / RESOLUTION);
  const h = Math.round((chunk.n1 - chunk.n) / RESOLUTION);
  const file = path.join(cacheDir, `nmt_${chunk.e}_${chunk.n}_${w}x${h}_${RESOLUTION}m.tif`);
  let buffer;
  try {
    buffer = await fs.readFile(file);
  } catch {
    const url = `${SERVICE}?SERVICE=WCS&VERSION=1.0.0&REQUEST=GetCoverage&COVERAGE=${COVERAGE}&CRS=EPSG:2180` +
      `&BBOX=${chunk.e},${chunk.n},${chunk.e1},${chunk.n1}&WIDTH=${w}&HEIGHT=${h}&FORMAT=image/tiff&INTERPOLATION=bilinear`;
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (!/tiff/.test(response.headers.get("content-type") ?? "")) throw new Error(await response.text());
        buffer = Buffer.from(await response.arrayBuffer());
        break;
      } catch (error) {
        if (attempt >= 4) throw new Error(`Nie udało się pobrać fragmentu NMT ${chunk.e},${chunk.n}: ${error.message}`);
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
    await fs.writeFile(file, buffer);
    downloaded += buffer.length;
  }
  const tiff = readTiff(buffer);
  if (tiff.width !== w || tiff.height !== h) throw new Error(`Nieoczekiwany rozmiar fragmentu: ${tiff.width}×${tiff.height}`);
  // Mosaic rows run south → north (row 0 at minN); TIFF rows run north → south.
  const column0 = Math.round((chunk.e - minE) / RESOLUTION);
  const row0 = Math.round((chunk.n - minN) / RESOLUTION);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let value = tiff.data[y * w + x];
      if (!Number.isFinite(value) || value < -100 || value > 3000 || (tiff.noData !== null && value === tiff.noData)) value = NaN;
      mosaic[(row0 + (h - 1 - y)) * mosaicWidth + column0 + x] = value;
    }
  }
  process.stdout.write(`\r${index + 1}/${chunks.length} (${(downloaded / 1048576).toFixed(1)} MB pobrano)`);
}
console.log();
const missing = fillGaps(mosaic, mosaicWidth, mosaicHeight);
if (missing) console.warn(`Uwaga: ${missing} próbek bez danych.`);

// Pixel centres: easting minE + (i + 0.5)·res, northing minN + (j + 0.5)·res.
const sampleMosaic = (easting, northing) => {
  const fx = Math.min(mosaicWidth - 1.001, Math.max(0, (easting - minE) / RESOLUTION - 0.5));
  const fy = Math.min(mosaicHeight - 1.001, Math.max(0, (northing - minN) / RESOLUTION - 0.5));
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const at = (x, y) => mosaic[y * mosaicWidth + x];
  const top = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * tx;
  const bottom = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * tx;
  return top + (bottom - top) * ty;
};
const project = (x, z) => {
  const geo = localToGeo(origin, x, z);
  return toCs92(geo.lon, geo.lat);
};
const originPoint = project(0, 0);
const baseHeight = Math.round(sampleMosaic(originPoint.easting, originPoint.northing) * 100) / 100;
const grid = new Int16Array(width * height);
let low = Infinity;
let high = -Infinity;
for (let row = 0; row < height; row++) {
  for (let column = 0; column < width; column++) {
    const { easting, northing } = project(x0 + column * cell, z0 + row * cell);
    const value = sampleMosaic(easting, northing);
    low = Math.min(low, value);
    high = Math.max(high, value);
    grid[row * width + column] = Math.round((value - baseHeight) * 100);
  }
}
await fs.writeFile(path.join(worldDir, "terrain.bin"), Buffer.from(grid.buffer));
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
}, null, 2));
console.log(`Zapisano terrain.bin: ${width} × ${height}, wysokości ${low.toFixed(1)}–${high.toFixed(1)} m n.p.m., 0 = ${baseHeight} m.`);
