# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Pszczyna Drive 3D — a browser driving game (Three.js + Rapier physics, Vite) on the real street layout of Pszczyna and surroundings, built from local OSM files and GUGiK elevation data. README.md (Polish) is the authoritative, very detailed description of behaviour (driving model, bridges/terrain rules, generated roadside details, rendering, streaming); read the relevant section before changing a subsystem and keep it updated when behaviour changes.

Language conventions: code comments and identifiers are English; UI strings, error messages shown to the user and README are Polish.

## Commands

On Windows use `npm.cmd` (PowerShell blocks `npm.ps1`). Node 22+.

- `npm.cmd run dev` — Vite dev server on 127.0.0.1 (no OSM editor API)
- `npm.cmd run build` then `npm.cmd start` — Express server (`server/server.js`) serving `dist/` on http://127.0.0.1:4173, plus the OSM file API used by the in-game OSM editor
- `npm.cmd test` — all tests (`node --test`, picks up `tests/*.test.js`)
- Single test file: `node --test tests/driving.test.js`; single test: `node --test --test-name-pattern="<regex>" tests/driving.test.js`
- `npm.cmd run fetch-map [-- file.osm ...]` — regenerate `public/world-data/` (`base.json` + `tiles/{x}_{z}.json`) from local OSM files (default: `map_pszczyna.osm` and `map.osm`). Needed after editing OSM files.
- `npm.cmd run fetch-terrain` — download GUGiK NMT via WCS into `.terrain-cache/` and write `terrain.json`/`terrain.bin`/`terrain-detail.bin`. Network-heavy; rarely needed.
- `npm.cmd run sync-config` — add tunables missing from `public/config/game.json` (code defaults; existing values kept). `-- --check` only reports.
- `.claude/launch.json` defines preview servers `pszczyna` (port 4173, needs a prior build) and `pszczyna-dev` (Vite, port 5173).

No linter is configured. CI (`.github/workflows/pages.yml`) runs `npm test` and `VITE_STATIC=1 npm run build` on pushes to `graphics-overhaul`/`main` and deploys to GitHub Pages. `VITE_STATIC=1` disables the OSM editor; the build uses `base: "./"`, so fetch data relative to `import.meta.env.BASE_URL`, never with absolute `/` paths.

## Architecture

**Offline pipeline (Node, `scripts/`)**: `osm-export.mjs` holds the OSM → world-data conversion (merging multiple OSM files with dedupe by id/version, 256 m tiles, building assigned to the tile of its centroid, neighbours get only its footprint as a vegetation obstacle, sign/traffic-signal direction from node topology). `fetch-map.mjs` is a thin CLI around it. `fetch-terrain.mjs` + `terrain-data.mjs` build the heightfield. Generated `public/world-data/` is committed — regenerate it rather than hand-editing.

**Runtime (`client/`)**:
- `tuning.js` — tunable constants: a module declares `const X = tunable("section.path", defaults)` and keeps using `X`; `applyGameConfig(gameConfig)` (main.js and tileWorker.js, before anything is built) merges game.json into it in place (Sets/arrays/objects keep identity, `"#rrggbb"` becomes a number where the default is one). Derived values go in the `onApply` callback, never in module-level code computed from a tunable. New tunables must be added to game.json with `npm.cmd run sync-config` (`tests/config.test.js` fails otherwise).
- `main.js` — bootstrap: loads `public/config/game.json` (car physics, camera, minimap, graphics presets, `poiModels`, plus every tunable section), creates renderer, environment, Rapier world, `GameWorld`, tile streamer, car, cameras, HUD, settings, postprocessing; runs the fixed 60 Hz physics step with render interpolation.
- `world.js` (`GameWorld`, ~7.6k lines) — the core: builds all world geometry (terrain draping, roads, bridges/underpasses, buildings, areas, POIs, markings, colliders). The **same class runs in two places**: the main thread calls `initBase` with `base.json` only (road/area indices, HUD, minimap, `surfaceHeight`), and `tileWorker.js` (an ES module Web Worker) runs it restricted to one tile's rectangle (areas clipped, lines split, generated objects seeded by global object index so tiles join seamlessly). Physics goes through a `physicsSink` so the worker can record colliders instead of creating them.
- `sceneTransfer.js` — serialises the worker's built scene into transferable buffers (GLB parts by reference, shared materials) and rebuilds it on the main thread. Anything new added to tile scenes must survive this round trip.
- `tileStreamer.js` — loads tiles nearest-first within render distance (max 2 concurrent), unloads geometry+colliders beyond range; startup waits only for `graphics.startupTileRadius`. Debug: `pszczyna.tileStreamer.stats()` in the browser console.
- `roadNetwork.js` — roads as one distance field (capsule chains + kerb arcs at junctions), surface and kerbs cut from the same marching-squares contour on a 0.5 m grid.
- `terrain.js` — heightfield sampling, bridge deck profiles. `roadsideDetails.js` — generated plots/fences, guard rails, ditches, fields, garden details. `wildPlants.js` — reeds and bushes along shores, forest edges, field margins (pure placement helpers seeded by world position + geometry); `props.js` — geometry of everyday objects (bins, mailboxes, woodpiles, benches, bales, hunting stands) placed by `GameWorld.addGardens`/`addProps`. Natural land-use edges are warped (`warpRing`/`edgeWarpOffset`) and fray via the `fringe` attribute (`addFringe` in `materialShaders.js`).
- Rendering: `materialShaders.js` (custom shader chunks, incl. building facade/interior mapping, field, grass), `buildingStyle.js` (deterministic per-building archetype/style from id seed; OSM colour/material tags win), `textures.js` (procedural PBR textures), `environment.js` (sky, time of day, weather, season), `postprocessing.js` (half-float → GTAO → bloom → tone map → SMAA), `foliage.js` + `treeImpostors.js` (instanced GLB trees near, baked impostor atlases far), `grassField.js` (GPU grass near the car).
- `car.js` — custom vehicle model on Rapier: car rides on `surfaceHeight` under four wheels via suspension, ground colliders are in a separate collision group the car body ignores (`GROUND_COLLISION_GROUPS` / `CAR_COLLISION_GROUPS`); only walls collide. Tyre forces are cleared every step.
- Life around the focus (main thread only, not tiles): `lifeNetwork.js` (pure, tested: OSM ways → graph split at shared nodes, `PathFollower` with Bézier corners, `createAreaIndex` with holes), `life.js` (traffic with right-of-way and gap keeping, parked cars on streets/car parks, pedestrians), `vehicles.js` (NPC cars: cab GLB recoloured via per-vertex `aMat`, one InstancedMesh), `humans.js` (procedural people, walk animation in the vertex shader, per-instance colours), `wildlife.js` (bird flocks, ducks on ponds, water index).
- On foot: `onFoot.js` — `Walker` (kinematic capsule + Rapier character controller; walls and cars collide, ground does not: it stands on `surfaceHeight`) and `WalkCamera`. `main.js` has three modes: `drive`, `walk`, `free` (E exits/enters the car, F toggles the free camera and returns to `groundMode`).
- `settings.js` — settings schema/store persisted in localStorage; `osmEditor.js` — in-game OSM editor talking to `/api/osm/*` in `server/server.js` (saves make a `.osm.bak` backup).

Key invariants:
- Flat ground layers (terrain, areas, water, roads, markings) do not write depth; they draw in fixed order `GROUND_ORDER` (`world.js`) and depth-test against `terrainDepthMesh` (terrain lowered 0.8 m). Use this instead of polygon offsets to avoid z-fighting.
- Rapier groups (`car.js`): ground colliders are skipped by the car and the walker (they ride on `surfaceHeight`); walls use default groups. NPC/parked car bodies use default groups, the walker is a member of the wall group so cars hit it.
- Natural ground carries a micro-relief (`GameWorld.reliefAt`, `terrain.relief`): `groundHeight` = `heightAt` + relief, used by the tile ground, draped natural layers (not "wet"/"water" shaded ones) and `surfaceHeight`; it is zero near ways and inside paved land use. Place things on the ground with `groundHeight`/`surfaceHeight`, not `heightAt`.
- Road surfaces sit ~0.13 m above the terrain (`ROAD_SURFACE_Y`), pavements a kerb higher; things placed from `surfaceHeight` need that offset.
- Everything generated must be deterministic (seeded from OSM ids / global indices), because tiles are built independently in the worker.
- GLB models under `models/` are bundled via `import.meta.glob`; tree models are `models/trees/oak.glb`/`pine.glb`, car is `models/vehicles/yellow-cab.glb`.

## Tests

Tests import client modules directly in Node (Three.js and Rapier work headless); browser globals are stubbed per test where needed (e.g. `driving.test.js` stubs `addEventListener`/`document` before importing `car.js`). `driving.test.js` checks the driving characteristics (acceleration, top speed, braking distance) against `public/config/game.json` — tuning car config values can break it.

## Other

- `map-viewer` is a git submodule (not checked out in CI).
- Root `*.osm` files are source map data (large); `unique-osm-tags.*` are reference lists of tags present in the data.
