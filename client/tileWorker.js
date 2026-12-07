import * as THREE from "three";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { GameWorld, setModelKtx2Loader } from "./world.js";
import { serializeScene } from "./sceneTransfer.js";
import { applyGameConfig } from "./tuning.js";

/**
 * Builds tile geometry off the main thread. Tiles are processed one at a time; the main
 * thread decides the order (nearest first) and how many requests are in flight.
 */
let world = null;
let baseUrl = null;
let queue = Promise.resolve();

function enqueue(job, id) {
  queue = queue.then(job).catch((error) => {
    self.postMessage({ type: "error", id, message: String(error?.stack ?? error) });
  });
}

self.onmessage = (event) => {
  const message = event.data;
  if (message.type === "init") enqueue(() => init(message), null);
  else if (message.type === "build") enqueue(() => build(message), message.id);
};

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Nie udało się pobrać ${url}: ${response.status}`);
  return response.json();
}

async function init(message) {
  baseUrl = new URL(message.baseUrl, self.location.href);
  // The worker only ships geometry of GLB parts (the main thread owns their materials), so
  // KTX2 textures merely have to decode: uncompressed fallback, no renderer to query.
  // basis/ lies beside world-data/ (both from public/), wherever the game is served from.
  const ktx2Loader = new KTX2Loader().setTranscoderPath(new URL("../basis/", baseUrl).href);
  ktx2Loader.workerConfig = {
    astcSupported: false, astcHDRSupported: false, etc1Supported: false, etc2Supported: false,
    dxtSupported: false, bptcSupported: false, pvrtcSupported: false,
  };
  setModelKtx2Loader(ktx2Loader);
  // The same game.json values as on the main thread, so tiles match the base world.
  applyGameConfig(message.gameConfig ?? {});
  world = new GameWorld(new THREE.Group(), null, message.gameConfig ?? {});
  world.initBase(await fetchJson(baseUrl));
  await world.loadTerrain(baseUrl);
  world.useTextureTokens();
  self.postMessage({ type: "ready" });
}

async function build({ id, x, z, file }) {
  const started = performance.now();
  const tile = file ? await fetchJson(new URL(`tiles/${x}_${z}.json`, baseUrl)) : {};
  const colliders = [];
  world.scene = new THREE.Group();
  world.physics = {
    addTrimesh(positions, indices, options) {
      colliders.push({ positions, indices, ...options });
    },
    addHeightfield(field) {
      colliders.push({ kind: "heightfield", ...field });
    },
  };
  world.treeBatches = null;
  world.tilePlotZones = null;
  await world.buildTile(tile, x, z);
  // Garden zones (lawn, paving, aprons) for the grass on the main thread.
  const plots = world.tilePlotZones ?? [];

  const { payload, transfer } = serializeScene(world.scene);
  for (const collider of colliders) {
    if (collider.kind === "heightfield") {
      transfer.push(collider.heights.buffer);
      continue;
    }
    // Building, plinth and bridge colliders are built at their final heights.
    transfer.push(collider.positions.buffer, collider.indices.buffer);
  }
  // Building outlines for the minimap, in local coordinates.
  const footprints = (tile.buildings ?? [])
    .filter((building) => building.points.length >= 4)
    .map((building) => world.localFeature(building).points.map((point) => [point.x, point.z]));
  world.scene = null;
  self.postMessage(
    { type: "tile", id, x, z, payload, colliders, footprints, plots, buildMs: performance.now() - started },
    transfer
  );
}
