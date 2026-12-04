import * as THREE from "three";

/**
 * Procedural PBR texture sets (albedo, normal and roughness maps) generated on the main
 * thread at startup. Albedo maps stay light and neutral so material/vertex colours from
 * OSM tags keep tinting them. Every set tiles seamlessly: all noise is periodic.
 */

const SIZE = 512;

function hash(x, y, seed) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Periodic value noise: `period` cells across the texture, so it wraps without seams. */
function valueNoise(u, v, period, seed) {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const wrap = (n) => ((n % period) + period) % period;
  const a = hash(wrap(x0), wrap(y0), seed);
  const b = hash(wrap(x0 + 1), wrap(y0), seed);
  const c = hash(wrap(x0), wrap(y0 + 1), seed);
  const d = hash(wrap(x0 + 1), wrap(y0 + 1), seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function fbm(u, v, period, octaves, seed) {
  let value = 0;
  let amplitude = 0.5;
  let total = 0;
  for (let octave = 0; octave < octaves; octave++) {
    value += valueNoise(u, v, period << octave, seed + octave * 17) * amplitude;
    total += amplitude;
    amplitude *= 0.5;
  }
  return value / total;
}

/** Fills albedo (0..1 rgb), height (0..1) and roughness (0..1) per pixel via `sample(u, v)`. */
function generate(sample, size = SIZE) {
  const albedo = new Uint8ClampedArray(size * size * 4);
  const rough = new Uint8ClampedArray(size * size * 4);
  const height = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const index = y * size + x;
      const result = sample(x / size, y / size);
      albedo[index * 4] = result.r * 255;
      albedo[index * 4 + 1] = result.g * 255;
      albedo[index * 4 + 2] = result.b * 255;
      albedo[index * 4 + 3] = (result.a ?? 1) * 255;
      const roughness = result.roughness * 255;
      rough[index * 4] = roughness;
      rough[index * 4 + 1] = roughness;
      rough[index * 4 + 2] = roughness;
      rough[index * 4 + 3] = 255;
      height[index] = result.height;
    }
  }
  return { albedo, rough, height, size };
}

function heightToNormal(height, size, strength) {
  const normal = new Uint8ClampedArray(size * size * 4);
  const at = (x, y) => height[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      const length = Math.hypot(dx, dy, 1);
      const index = (y * size + x) * 4;
      normal[index] = (-dx / length * 0.5 + 0.5) * 255;
      // Canvas rows grow downwards while texture v grows upwards.
      normal[index + 1] = (dy / length * 0.5 + 0.5) * 255;
      normal[index + 2] = (1 / length * 0.5 + 0.5) * 255;
      normal[index + 3] = 255;
    }
  }
  return normal;
}

function toTexture(pixels, size, { srgb = false, repeat = 1 } = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  canvas.getContext("2d").putImageData(new ImageData(pixels, size, size), 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat, repeat);
  texture.anisotropy = 8;
  return texture;
}

function textureSet(data, normalStrength, repeat) {
  return {
    map: toTexture(data.albedo, data.size, { srgb: true, repeat }),
    normalMap: toTexture(heightToNormal(data.height, data.size, normalStrength), data.size, { repeat }),
    roughnessMap: toTexture(data.rough, data.size, { repeat }),
  };
}

const grey = (value, roughness, height, tint = [1, 1, 1]) => ({
  r: value * tint[0], g: value * tint[1], b: value * tint[2], roughness, height,
});

/** Asphalt, one tile = 5 m (road UVs are in 5 m units): aggregate, stains and cracks. */
function asphalt() {
  const size = SIZE;
  const cracks = new Float32Array(size * size);
  for (let crack = 0; crack < 4; crack++) {
    let x = hash(crack, 1, 91) * size;
    let y = hash(crack, 2, 91) * size;
    let angle = hash(crack, 3, 91) * Math.PI * 2;
    const steps = 120 + hash(crack, 4, 91) * 260;
    for (let step = 0; step < steps; step++) {
      angle += (hash(crack, step, 92) - 0.5) * 0.7;
      x += Math.cos(angle);
      y += Math.sin(angle);
      const px = ((Math.round(x) % size) + size) % size;
      const py = ((Math.round(y) % size) + size) % size;
      cracks[py * size + px] = 1;
    }
  }
  const data = generate((u, v) => {
    const grain = fbm(u, v, 64, 3, 5);
    const speck = hash(Math.floor(u * size), Math.floor(v * size), 7);
    const large = fbm(u, v, 4, 3, 11);
    let value = 0.78 + grain * 0.14 + (speck > 0.93 ? 0.12 : speck < 0.05 ? -0.12 : 0) + (large - 0.5) * 0.12;
    let roughness = 0.86 + (grain - 0.5) * 0.1;
    let height = grain * 0.6 + speck * 0.25;
    // Worn, darker wheel paths and soft stains instead of hard-edged repairs, which would
    // repeat visibly every 5 m.
    const stain = fbm(u, v, 3, 2, 37);
    value *= 1 - Math.max(0, stain - 0.55) * 0.35;
    roughness -= Math.max(0, stain - 0.55) * 0.15;
    const crack = cracks[Math.floor(v * size) * size + Math.floor(u * size)];
    if (crack) {
      value *= 0.55;
      height -= 0.8;
    }
    return grey(value, roughness, height);
  });
  return textureSet(data, 2.2, 1);
}

/** Concrete pavers 20 × 10 cm in running bond; one tile = 5 m of walkway UV (repeat 2). */
function paving() {
  const columns = 12;
  const rows = 24;
  const data = generate((u, v) => {
    const row = Math.floor(v * rows);
    const shifted = u * columns + (row % 2) * 0.5;
    const column = Math.floor(shifted);
    const fx = shifted - column;
    const fy = v * rows - row;
    const edge = Math.min(fx, 1 - fx, fy * 0.5, (1 - fy) * 0.5) * 2;
    const joint = edge < 0.06;
    const bevel = Math.min(edge / 0.16, 1);
    const tone = 0.8 + hash(column % columns, row, 3) * 0.16 + (fbm(u, v, 32, 2, 4) - 0.5) * 0.1;
    if (joint) return grey(0.55, 0.95, 0);
    return grey(tone, 0.78 + hash(column, row, 5) * 0.12, 0.4 + bevel * 0.6);
  });
  return textureSet(data, 3, 2);
}

/** Plaster, one tile = 4 m of facade (UVs in metres, repeat 0.25). */
function plaster() {
  const data = generate((u, v) => {
    const fine = fbm(u, v, 96, 3, 21);
    const blotch = fbm(u, v, 6, 4, 23);
    // Vertical rain streaks.
    const streak = fbm(u, v * 0.08, 48, 2, 25);
    const value = 0.9 + (fine - 0.5) * 0.08 + (blotch - 0.5) * 0.1 - Math.max(0, streak - 0.62) * 0.35;
    return grey(value, 0.86 + (fine - 0.5) * 0.1, fine * 0.7 + blotch * 0.3);
  });
  return textureSet(data, 1.2, 0.25);
}

/** Clay roof tiles, one tile = 2 m (roof UVs in metres, repeat 0.5); u along the ridge. */
function roofTiles() {
  const columns = 8;
  const rows = 6;
  const data = generate((u, v) => {
    const row = Math.floor(v * rows);
    const shifted = u * columns + (row % 2) * 0.5;
    const column = Math.floor(shifted);
    const fx = shifted - column;
    const fy = v * rows - row;
    // Curved pantile profile across, overlap shadow at the lower edge of each course.
    const profile = Math.sin(fx * Math.PI);
    const overlap = fy < 0.12 ? fy / 0.12 : 1;
    const tone = 0.78 + hash(column % columns, row, 41) * 0.2;
    const value = tone * (0.72 + profile * 0.28) * (0.65 + overlap * 0.35);
    return grey(value, 0.7 + (1 - profile) * 0.15, profile * 0.6 + (1 - fy) * 0.4);
  });
  return textureSet(data, 4, 0.5);
}

/**
 * Lawn, one tile = 4 m (area UVs are metres, repeat 0.25): dense short blades in several
 * greens, dry straw, clover clumps and bits of soil. Albedo carries the real green; OSM land
 * use only tints it slightly.
 */
function lawn() {
  const size = SIZE;
  const blades = new Float32Array(size * size);
  const bladeTone = new Float32Array(size * size);
  // Short, mostly upright strokes; written into a height field and a per-blade tone.
  for (let blade = 0; blade < 26000; blade++) {
    let x = hash(blade, 1, 51) * size;
    let y = hash(blade, 2, 51) * size;
    const angle = -Math.PI / 2 + (hash(blade, 3, 51) - 0.5) * 1.6;
    const length = 4 + hash(blade, 4, 51) * 9;
    const tone = hash(blade, 5, 51);
    for (let step = 0; step < length; step++) {
      const px = ((Math.round(x) % size) + size) % size;
      const py = ((Math.round(y) % size) + size) % size;
      const index = py * size + px;
      const h = 0.35 + (step / length) * 0.65;
      if (h > blades[index]) {
        blades[index] = h;
        bladeTone[index] = tone;
      }
      x += Math.cos(angle);
      y += Math.sin(angle);
    }
  }
  const data = generate((u, v) => {
    const index = Math.floor(v * size) * size + Math.floor(u * size);
    const blade = blades[index];
    const tone = bladeTone[index];
    const clover = smoothstepJs(0.62, 0.72, fbm(u, v, 8, 3, 61));
    const dry = smoothstepJs(0.55, 0.8, fbm(u, v, 4, 3, 67));
    const soil = blade === 0 && hash(Math.floor(u * size), Math.floor(v * size), 71) > 0.55;
    // Base colour between deep and fresh green, a few straw-coloured dry blades.
    let r = 0.2 + tone * 0.14;
    let g = 0.36 + tone * 0.2;
    let b = 0.1 + tone * 0.06;
    if (tone > 0.93 || (dry > 0.5 && tone > 0.7)) {
      r = 0.55; g = 0.5; b = 0.26;
    }
    r = r * (1 - clover * 0.25);
    g = g * (1 + clover * 0.08);
    const shade = blade === 0 ? 0.55 : 0.62 + blade * 0.38;
    if (soil) return { r: 0.3, g: 0.25, b: 0.16, roughness: 1, height: 0 };
    return { r: r * shade, g: g * shade, b: b * shade, roughness: 0.82 + (1 - blade) * 0.15, height: blade * 0.8 + clover * 0.2 };
  });
  // Brighten towards a neutral-ish mid tone so material tints stay subtle (sRGB albedo).
  for (let index = 0; index < data.albedo.length; index += 4) {
    for (let channel = 0; channel < 3; channel++) {
      data.albedo[index + channel] = Math.min(255, Math.pow(data.albedo[index + channel] / 255, 0.62) * 255);
    }
  }
  return textureSet(data, 2.4, 0.25);
}

function smoothstepJs(edge0, edge1, x) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Chain-link fence: alpha-tested diamond mesh, one tile = 1 m. */
function chainLink() {
  const data = generate((u, v) => {
    const a = Math.abs(((u + v) * 16) % 1 - 0.5);
    const b = Math.abs(((u - v + 1) * 16) % 1 - 0.5);
    const wire = Math.max(a, b) > 0.43;
    return { r: 0.62, g: 0.65, b: 0.63, a: wire ? 1 : 0, roughness: 0.45, height: wire ? 1 : 0 };
  }, 256);
  const map = toTexture(data.albedo, data.size, { srgb: true });
  return { map };
}

/**
 * Wooden picket fence: 10 boards per metre with pointed tops on two rails. One tile spans
 * 1 m along the fence and the whole fence height (v = 0 bottom, 1 top).
 */
function picketFence() {
  const data = generate((u, t) => {
    const x = (u * 10) % 1;
    const grain = 0.86 + Math.sin(u * 900 + Math.sin(t * 40) * 2) * 0.04 + Math.sin(u * 10 * 6.28 + 1.3) * 0.03;
    const rail = (t > 0.2 && t < 0.27) || (t > 0.74 && t < 0.81);
    let board = x > 0.08 && x < 0.76;
    // Pointed tops (t = 0 is the top edge of the texture).
    if (board && t < 0.1) board = Math.abs(x - 0.42) < (t / 0.1) * 0.34;
    if (!board && !rail) return { r: 0, g: 0, b: 0, a: 0, roughness: 1, height: 0 };
    const shade = board ? grain : 0.62;
    return { r: shade, g: shade, b: shade, a: 1, roughness: 0.85, height: board ? 1 : 0.5 };
  }, 256);
  return { map: toTexture(data.albedo, data.size, { srgb: true }) };
}

/** Steel bar panel fence: 8 vertical bars per metre in a frame (one tile = 1 m × height). */
function panelFence() {
  const data = generate((u, t) => {
    const x = (u * 8) % 1;
    const bar = x < 0.16;
    const frame = t < 0.035 || t > 0.965 || (t > 0.47 && t < 0.5);
    if (!bar && !frame) return { r: 0, g: 0, b: 0, a: 0, roughness: 1, height: 0 };
    const shade = bar ? 0.82 + Math.sin(x / 0.16 * Math.PI) * 0.12 : 0.88;
    return { r: shade, g: shade, b: shade, a: 1, roughness: 0.5, height: 1 };
  }, 256);
  return { map: toTexture(data.albedo, data.size, { srgb: true }) };
}

/**
 * Washed gravel (opaska, garden beds), one tile = 1 m (UVs in metres): rounded pebbles of a
 * few centimetres in mixed light tones, dark gaps between them.
 */
function gravel() {
  const cells = 40;
  const data = generate((u, v) => {
    const x = u * cells;
    const y = v * cells;
    const cx = Math.floor(x);
    const cy = Math.floor(y);
    let nearest = Infinity;
    let second = Infinity;
    let id = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const gx = (cx + dx + cells) % cells;
        const gy = (cy + dy + cells) % cells;
        const px = cx + dx + 0.15 + hash(gx, gy, 71) * 0.7;
        const py = cy + dy + 0.15 + hash(gx, gy, 73) * 0.7;
        const d = Math.hypot(x - px, y - py);
        if (d < nearest) {
          second = nearest;
          nearest = d;
          id = gx * 131 + gy;
        } else if (d < second) second = d;
      }
    }
    // Distance to the border between two pebbles: rounded tops, dark joints.
    const border = second - nearest;
    const dome = Math.min(1, border / 0.35);
    const tone = 0.62 + hash(id, 1, 75) * 0.3;
    const warm = hash(id, 2, 77);
    const tint = warm < 0.3 ? [1.04, 0.98, 0.9] : warm > 0.8 ? [0.93, 0.95, 1] : [1, 1, 1];
    const value = tone * (0.45 + 0.55 * Math.sqrt(dome));
    return grey(value, 0.75 + (1 - dome) * 0.2, Math.sqrt(dome), tint);
  }, 256);
  return textureSet(data, 2.5, 1);
}

export function createTextureLibrary() {
  const road = asphalt();
  const pavers = paving();
  const facade = plaster();
  const roof = roofTiles();
  const grass = lawn();
  const stones = gravel();
  return {
    lawn: grass.map,
    lawnNormal: grass.normalMap,
    lawnRough: grass.roughnessMap,
    road: road.map,
    roadNormal: road.normalMap,
    roadRough: road.roughnessMap,
    paving: pavers.map,
    pavingNormal: pavers.normalMap,
    pavingRough: pavers.roughnessMap,
    facade: facade.map,
    facadeNormal: facade.normalMap,
    facadeRough: facade.roughnessMap,
    roof: roof.map,
    roofNormal: roof.normalMap,
    roofRough: roof.roughnessMap,
    gravel: stones.map,
    gravelNormal: stones.normalMap,
    gravelRough: stones.roughnessMap,
    fence: chainLink().map,
    fencePicket: picketFence().map,
    fencePanel: panelFence().map,
  };
}

/** Texture names used by world geometry; inside the worker each becomes a token. */
export const TEXTURE_NAMES = [
  "road", "roadNormal", "roadRough", "paving", "pavingNormal", "pavingRough",
  "facade", "facadeNormal", "facadeRough", "roof", "roofNormal", "roofRough", "fence", "fencePicket", "fencePanel",
  "lawn", "lawnNormal", "lawnRough", "gravel", "gravelNormal", "gravelRough",
];
