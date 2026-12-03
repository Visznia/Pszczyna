// Pure helpers for turning the GUGiK terrain model into the game's height grid:
// EPSG:2180 projection, a minimal TIFF reader and the local grid layout.

const GRS80 = { a: 6378137, f: 1 / 298.257222101 };
// EPSG:2180 (ETRS89 / Poland CS92): transverse Mercator, central meridian 19°.
const CS92 = { lon0: 19, k0: 0.9993, falseEasting: 500000, falseNorthing: -5300000 };

/** Geographic (degrees) → EPSG:2180 easting / northing in metres (Krüger series). */
export function toCs92(lon, lat) {
  const { a, f } = GRS80;
  const n = f / (2 - f);
  const A = (a / (1 + n)) * (1 + n * n / 4 + n ** 4 / 64);
  const alpha = [
    n / 2 - (2 / 3) * n * n + (5 / 16) * n ** 3,
    (13 / 48) * n * n - (3 / 5) * n ** 3,
    (61 / 240) * n ** 3,
  ];
  const phi = (lat * Math.PI) / 180;
  const lambda = ((lon - CS92.lon0) * Math.PI) / 180;
  const e = Math.sqrt(f * (2 - f));
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(lambda));
  const eta = Math.atanh(Math.sin(lambda) / Math.sqrt(1 + t * t));
  let x = xi;
  let y = eta;
  alpha.forEach((value, index) => {
    const j = 2 * (index + 1);
    x += value * Math.sin(j * xi) * Math.cosh(j * eta);
    y += value * Math.cos(j * xi) * Math.sinh(j * eta);
  });
  return {
    easting: CS92.falseEasting + CS92.k0 * A * y,
    northing: CS92.falseNorthing + CS92.k0 * A * x,
  };
}

/** The game's local metres (x east, z south of the origin) → longitude / latitude. */
export function localToGeo(origin, x, z) {
  return {
    lon: origin.lon + x / (111320 * Math.cos((origin.lat * Math.PI) / 180)),
    lat: origin.lat - z / 111320,
  };
}

/**
 * Reads a single-band, uncompressed float32 / int16 / uint16 TIFF (strips or tiles).
 * Returns { width, height, data: Float32Array (row-major, top row first), noData }.
 */
export function readTiff(buffer) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const little = view.getUint16(0) === 0x4949;
  if (view.getUint16(2, little) !== 42) throw new Error("To nie jest plik TIFF");
  const typeSize = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 11: 4, 12: 8, 16: 8 };
  const tags = new Map();
  let offset = view.getUint32(4, little);
  const count = view.getUint16(offset, little);
  for (let index = 0; index < count; index++) {
    const entry = offset + 2 + index * 12;
    const tag = view.getUint16(entry, little);
    const type = view.getUint16(entry + 2, little);
    const length = view.getUint32(entry + 4, little);
    const size = (typeSize[type] ?? 1) * length;
    const at = size <= 4 ? entry + 8 : view.getUint32(entry + 8, little);
    const values = [];
    if (type === 2) {
      tags.set(tag, buffer.subarray(at, at + length).toString("latin1").replace(/\0+$/, ""));
      continue;
    }
    for (let k = 0; k < length; k++) {
      if (type === 3) values.push(view.getUint16(at + k * 2, little));
      else if (type === 4) values.push(view.getUint32(at + k * 4, little));
      else if (type === 11) values.push(view.getFloat32(at + k * 4, little));
      else if (type === 12) values.push(view.getFloat64(at + k * 8, little));
      else values.push(view.getUint8(at + k));
    }
    tags.set(tag, values);
  }
  const first = (tag, fallback) => tags.get(tag)?.[0] ?? fallback;
  const width = first(256);
  const height = first(257);
  const bits = first(258, 8);
  const compression = first(259, 1);
  const format = first(339, 1);
  if (compression !== 1) throw new Error(`Nieobsługiwana kompresja TIFF: ${compression}`);
  if (first(277, 1) !== 1) throw new Error("Oczekiwano jednego kanału w TIFF");
  const read = (at) => bits === 32 && format === 3 ? view.getFloat32(at, little)
    : bits === 16 && format === 2 ? view.getInt16(at, little)
    : bits === 16 ? view.getUint16(at, little)
    : bits === 32 && format === 2 ? view.getInt32(at, little)
    : NaN;
  const bytes = bits / 8;
  const data = new Float32Array(width * height);
  if (tags.has(322)) {
    const tileWidth = first(322);
    const tileHeight = first(323);
    const offsets = tags.get(324);
    const across = Math.ceil(width / tileWidth);
    offsets.forEach((start, index) => {
      const tx = (index % across) * tileWidth;
      const ty = Math.floor(index / across) * tileHeight;
      for (let y = 0; y < tileHeight && ty + y < height; y++) {
        for (let x = 0; x < tileWidth && tx + x < width; x++) {
          data[(ty + y) * width + tx + x] = read(start + (y * tileWidth + x) * bytes);
        }
      }
    });
  } else {
    const offsets = tags.get(273);
    const rowsPerStrip = first(278, height);
    offsets.forEach((start, index) => {
      for (let y = 0; y < rowsPerStrip && index * rowsPerStrip + y < height; y++) {
        for (let x = 0; x < width; x++) {
          data[(index * rowsPerStrip + y) * width + x] = read(start + (y * width + x) * bytes);
        }
      }
    });
  }
  const noDataText = tags.get(42113);
  const noData = typeof noDataText === "string" && noDataText.trim() !== "" ? Number(noDataText) : null;
  return { width, height, data, noData };
}

/**
 * Rectangles (local metres, x0/z0/x1/z1) that get the 1 m terrain model: around every bridge
 * and tunnel (80 m) and interchange ramp (40 m), merged where they overlap.
 */
export function detailRects(ways, toLocal) {
  const rects = [];
  for (const way of ways) {
    const margin = way.bridge || way.tunnel ? 80 : /_link$/.test(way.type ?? "") ? 40 : -1;
    if (margin < 0 || way.points.length < 2) continue;
    const points = way.points.map((point) => toLocal(point.lon, point.lat));
    rects.push({
      x0: Math.floor(Math.min(...points.map((point) => point.x)) - margin),
      z0: Math.floor(Math.min(...points.map((point) => point.z)) - margin),
      x1: Math.ceil(Math.max(...points.map((point) => point.x)) + margin),
      z1: Math.ceil(Math.max(...points.map((point) => point.z)) + margin),
    });
  }
  for (let merged = true; merged;) {
    merged = false;
    for (let i = 0; i < rects.length && !merged; i++) {
      for (let j = i + 1; j < rects.length && !merged; j++) {
        const [a, b] = [rects[i], rects[j]];
        if (a.x0 < b.x1 && b.x0 < a.x1 && a.z0 < b.z1 && b.z0 < a.z1) {
          rects[i] = { x0: Math.min(a.x0, b.x0), z0: Math.min(a.z0, b.z0), x1: Math.max(a.x1, b.x1), z1: Math.max(a.z1, b.z1) };
          rects.splice(j, 1);
          merged = true;
        }
      }
    }
  }
  return rects;
}

/** Fills invalid samples (NaN) from valid neighbours, ring by ring. */
export function fillGaps(data, width, height) {
  let missing = 0;
  for (const value of data) if (Number.isNaN(value)) missing++;
  for (let pass = 0; pass < 200 && missing > 0; pass++) {
    const next = data.slice();
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        if (!Number.isNaN(data[index])) continue;
        let sum = 0;
        let count = 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const value = data[ny * width + nx];
          if (!Number.isNaN(value)) {
            sum += value;
            count++;
          }
        }
        if (count) {
          next[index] = sum / count;
          missing--;
        }
      }
    }
    data.set(next);
  }
  return missing;
}
