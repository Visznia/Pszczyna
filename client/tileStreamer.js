import { loadModelParts, markTileGround } from "./world.js";
import { createSceneDeserializer, disposeTileGroup } from "./sceneTransfer.js";
import { tunable } from "./tuning.js";

/** game.json "streaming": tile loading and tile level of detail (m). */
const STREAMING = tunable("streaming", {
  /** Tiles built by the worker at the same time. */
  maxInFlight: 2,
  // Tile LOD: beyond this distance (to the nearest point of the tile) curbs, markings, street
  // furniture, small props, fences and lawn tufts are hidden. Hysteresis avoids flicker at the edge.
  detailHideDistance: 460,
  detailShowDistance: 400,
  // Second, nearer step for the finest details (detailTier "near": full kerbs, road markings,
  // plot fences). Between the two steps "far" details stand in for them (a flat kerb top).
  nearDetailHideDistance: 230,
  nearDetailShowDistance: 200,
  /** Tiles are unloaded this many tile sizes beyond the render distance. */
  unloadMarginTiles: 2,
});

/**
 * Loads 256 m tiles around the player from the tile worker and unloads distant ones.
 * The physics sink receives building colliders (`addTrimesh`) and returns a handle that
 * `removeCollider` accepts when the tile is unloaded.
 */
export function createTileStreamer({ scene, world, physics, minimap, baseUrl, gameConfig, onTileLoaded }) {
  const tileSize = world.tileSize;
  const known = new Map(world.tiles.map((tile) => [`${tile.x}_${tile.z}`, tile]));
  const loaded = new Map(); // key -> { group, colliders }
  const pending = new Map(); // id -> { key, resolve, reject }
  const wanted = new Set();
  let inFlight = 0;
  let nextId = 1;
  let focus = { x: 0, z: 0 };
  const waiters = [];

  const deserialize = createSceneDeserializer({
    textures: world.textures,
    resolveShared: async (ref) => {
      const split = ref.lastIndexOf("#");
      const parts = await loadModelParts(ref.slice(0, split));
      return parts[Number(ref.slice(split + 1))];
    },
  });

  const worker = new Worker(new URL("./tileWorker.js", import.meta.url), { type: "module" });
  const ready = new Promise((resolve, reject) => {
    worker.addEventListener("message", function onReady(event) {
      if (event.data.type === "ready") {
        worker.removeEventListener("message", onReady);
        resolve();
      } else if (event.data.type === "error" && event.data.id === null) {
        reject(new Error(event.data.message));
      }
    });
  });
  worker.addEventListener("error", (event) => console.error("Błąd workera kafelków", event.message));
  worker.addEventListener("message", (event) => {
    const message = event.data;
    if (message.type === "tile") receiveTile(message);
    else if (message.type === "error" && message.id !== null) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      inFlight--;
      console.error(`Nie udało się zbudować kafelka ${request?.key}:`, message.message);
      if (request) loaded.set(request.key, { group: null, colliders: [], failed: true });
      pump();
      notifyWaiters();
    }
  });
  worker.postMessage({ type: "init", baseUrl: new URL(baseUrl, location.href).href, gameConfig });

  async function receiveTile(message) {
    const request = pending.get(message.id);
    pending.delete(message.id);
    const key = request.key;
    try {
      const group = await deserialize(message.payload);
      if (!wanted.has(key)) {
        disposeTileGroup(group);
        loaded.delete(key);
        return;
      }
      scene.add(group);
      let hasGround = false;
      group.traverse((object) => {
        if (object.userData.treeBatch) world.registerTreeBatch(object);
        if (object.name === "tileGround") {
          markTileGround(object.material);
          hasGround = true;
        }
      });
      // The base ground chunks this tile completes are hidden (see addBaseGroundChunks).
      if (hasGround) world.setTileGroundLoaded?.(key, true);
      const colliders = message.colliders.map((collider) => collider.kind === "heightfield"
        ? physics.addHeightfield(collider)
        : physics.addTrimesh(collider.positions, collider.indices, collider)
      );
      minimap?.addBuildings?.(key, message.footprints);
      world.setTilePlots?.(key, message.plots);
      const entry = { group, colliders, hasGround };
      loaded.set(key, entry);
      updateDetailLevel(key, entry);
      onTileLoaded?.(key, message.buildMs);
    } catch (error) {
      console.error(`Nie udało się wczytać kafelka ${key}:`, error);
      loaded.set(key, { group: null, colliders: [], failed: true });
    } finally {
      inFlight--;
      pump();
      notifyWaiters();
    }
  }

  function tileDistance(tile) {
    const centerX = (tile.x + 0.5) * tileSize;
    const centerZ = (tile.z + 0.5) * tileSize;
    return Math.hypot(centerX - focus.x, centerZ - focus.z);
  }

  function nearestDistance(key) {
    const tile = known.get(key);
    const dx = Math.max(tile.x * tileSize - focus.x, 0, focus.x - (tile.x + 1) * tileSize);
    const dz = Math.max(tile.z * tileSize - focus.z, 0, focus.z - (tile.z + 1) * tileSize);
    return Math.hypot(dx, dz);
  }

  function updateDetailLevel(key, entry) {
    if (!entry.group) return;
    const distance = nearestDistance(key);
    const visible = entry.detailVisible ?? true;
    const next = visible ? distance < STREAMING.detailHideDistance : distance < STREAMING.detailShowDistance;
    const nearVisible = entry.nearDetailVisible ?? true;
    const nextNear = next && (nearVisible ? distance < STREAMING.nearDetailHideDistance : distance < STREAMING.nearDetailShowDistance);
    if (next === visible && nextNear === nearVisible && entry.detailVisible !== undefined) return;
    entry.detailVisible = next;
    entry.nearDetailVisible = nextNear;
    for (const object of entry.group.userData.detailObjects ?? []) {
      const tier = object.userData.detailTier;
      object.visible = tier === "near" ? nextNear : tier === "far" ? next && !nextNear : next;
    }
  }

  function pump() {
    if (inFlight >= STREAMING.maxInFlight) return;
    const candidates = [...wanted]
      .filter((key) => !loaded.has(key))
      .map((key) => known.get(key))
      .sort((a, b) => tileDistance(a) - tileDistance(b));
    for (const tile of candidates) {
      if (inFlight >= STREAMING.maxInFlight) break;
      const key = `${tile.x}_${tile.z}`;
      const id = nextId++;
      loaded.set(key, { group: null, colliders: [], loading: true });
      pending.set(id, { key });
      inFlight++;
      worker.postMessage({ type: "build", id, x: tile.x, z: tile.z, file: tile.file });
    }
  }

  function unload(key) {
    const entry = loaded.get(key);
    if (!entry || entry.loading) return;
    loaded.delete(key);
    if (!entry.group) return;
    if (entry.hasGround) world.setTileGroundLoaded?.(key, false);
    world.setTilePlots?.(key, null);
    scene.remove(entry.group);
    entry.group.traverse((object) => {
      if (object.userData.treeBatch) world.unregisterTreeBatch(object);
    });
    disposeTileGroup(entry.group);
    for (const collider of entry.colliders) physics.removeCollider(collider);
  }

  function notifyWaiters() {
    for (let index = waiters.length - 1; index >= 0; index--) {
      if (waiters[index].keys.every((key) => loaded.get(key) && !loaded.get(key).loading)) {
        waiters[index].resolve();
        waiters.splice(index, 1);
      }
    }
  }

  function keysWithin(position, radius) {
    const keys = [];
    const minX = Math.floor((position.x - radius) / tileSize);
    const maxX = Math.floor((position.x + radius) / tileSize);
    const minZ = Math.floor((position.z - radius) / tileSize);
    const maxZ = Math.floor((position.z + radius) / tileSize);
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        const key = `${x}_${z}`;
        const tile = known.get(key);
        if (tile && tileDistance(tile) <= radius + tileSize * 0.71) keys.push(key);
      }
    }
    return keys;
  }

  return {
    ready,

    /** Sets the streaming focus; loads tiles within `radius` and drops those well beyond it. */
    update(position, radius) {
      focus = { x: position.x, z: position.z };
      wanted.clear();
      for (const key of keysWithin(position, radius)) wanted.add(key);
      const keep = new Set(keysWithin(position, radius + tileSize * STREAMING.unloadMarginTiles));
      for (const key of [...loaded.keys()]) {
        if (!keep.has(key)) unload(key);
        else {
          if (!wanted.has(key)) wanted.add(key);
          updateDetailLevel(key, loaded.get(key));
        }
      }
      pump();
    },

    /** Resolves once every tile within `radius` of `position` has been built. */
    async loadAround(position, radius) {
      await ready;
      const keys = keysWithin(position, radius);
      const done = new Promise((resolve) => waiters.push({ keys, resolve }));
      this.update(position, radius);
      notifyWaiters();
      return done;
    },

    stats() {
      let built = 0;
      for (const entry of loaded.values()) if (!entry.loading) built++;
      let detailed = 0;
      let nearDetailed = 0;
      for (const entry of loaded.values()) {
        if (entry.group && entry.detailVisible) detailed++;
        if (entry.group && entry.nearDetailVisible) nearDetailed++;
      }
      return { loaded: built, inFlight, wanted: wanted.size, detailed, nearDetailed };
    },
  };
}
