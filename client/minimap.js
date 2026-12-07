import { tunable } from "./tuning.js";

const CELL_SIZE = 200;

/** game.json "minimap.style": what the minimap draws and in which colours (CSS colours, px). */
const STYLE = tunable("minimap.style", {
  majorRoads: new Set(["motorway", "trunk", "primary", "secondary"]),
  pathTypes: new Set(["footway", "path", "cycleway", "track", "bridleway", "pedestrian"]),
  hiddenWayTypes: new Set(["steps", "corridor", "platform"]),
  background: "#1d2821",
  water: "rgba(86,140,165,.85)",
  forest: "rgba(52,84,58,.75)",
  building: "rgba(150,140,125,.42)",
  waterway: "rgba(96,150,180,.9)",
  /** Waterway line width: its OSM width times this, at least waterwayMinWidth. */
  waterwayWidthScale: 0.35,
  waterwayMinWidth: 1.2,
  majorRoad: { color: "rgba(232,226,200,.9)", width: 3 },
  path: { color: "rgba(190,195,181,.35)", width: 1 },
  road: { color: "rgba(196,200,186,.72)", width: 2 },
  player: "#e74d45",
  playerOutline: "#fff",
  label: "rgba(255,255,255,.72)",
});
const MAJOR_ROADS = STYLE.majorRoads;
const HIDDEN_WAY_TYPES = STYLE.hiddenWayTypes;

/**
 * Spatial index of map features in local coordinates, so each frame only touches
 * the features that are actually near the player.
 */
function insertFeature(cells, feature) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const point of feature.points) {
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minZ = Math.min(minZ, point.z);
    maxZ = Math.max(maxZ, point.z);
  }
  for (let x = Math.floor(minX / CELL_SIZE); x <= Math.floor(maxX / CELL_SIZE); x++) {
    for (let z = Math.floor(minZ / CELL_SIZE); z <= Math.floor(maxZ / CELL_SIZE); z++) {
      const key = `${x}:${z}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(feature);
    }
  }
}

function buildIndex(world, mapData) {
  const cells = new Map();
  const toLocal = (points) => points.map((point) => world.geoToLocal(point.lon, point.lat));
  const insert = (feature) => insertFeature(cells, feature);

  let order = 0;
  for (const area of mapData.areas ?? []) {
    if ((area.kind !== "water" && area.kind !== "forest") || area.points.length < 4) continue;
    insert({ layer: 0, order: order++, kind: area.kind, fill: true, points: toLocal(area.points) });
  }
  for (const waterway of mapData.waterways ?? []) {
    if (waterway.points.length < 2) continue;
    insert({ layer: 1, order: order++, kind: "waterway", width: waterway.width, points: toLocal(waterway.points) });
  }
  for (const building of mapData.buildings ?? []) {
    if (building.points.length < 4) continue;
    insert({ layer: 2, order: order++, kind: "building", fill: true, points: toLocal(building.points) });
  }
  for (const way of mapData.ways ?? []) {
    if (way.points.length < 2 || HIDDEN_WAY_TYPES.has(way.type)) continue;
    insert({ layer: 3, order: order++, kind: way.type, points: toLocal(way.points) });
  }
  return cells;
}

function featureStyle(feature) {
  if (feature.kind === "water") return { fill: STYLE.water };
  if (feature.kind === "forest") return { fill: STYLE.forest };
  if (feature.kind === "building") return { fill: STYLE.building };
  if (feature.kind === "waterway") return { stroke: STYLE.waterway, width: Math.max(STYLE.waterwayMinWidth, feature.width * STYLE.waterwayWidthScale) };
  const line = MAJOR_ROADS.has(feature.kind) ? STYLE.majorRoad : STYLE.pathTypes.has(feature.kind) ? STYLE.path : STYLE.road;
  return { stroke: line.color, width: line.width };
}

export function createMinimap(app, world, config = {}) {
  const canvas = app.querySelector("#minimap canvas");
  const context = canvas.getContext("2d");
  let rangeMeters = config.rangeMeters ?? 520;
  let rotateWithCar = false;
  const playerRadius = config.playerRadius ?? 5;
  const mapData = world.getMapData();
  const cells = buildIndex(world, mapData);
  const tilesWithBuildings = new Set();

  return {
    /** Buildings arrive with streamed tiles; outlines are tiny, so they stay once added. */
    addBuildings(tileKey, footprints) {
      if (tilesWithBuildings.has(tileKey)) return;
      tilesWithBuildings.add(tileKey);
      for (const footprint of footprints) {
        insertFeature(cells, {
          layer: 2,
          order: 0,
          kind: "building",
          fill: true,
          points: footprint.map(([x, z]) => ({ x, z })),
        });
      }
    },

    /** Width of the map in metres and whether it turns so the car always points up. */
    setOptions({ range = rangeMeters, rotate = rotateWithCar } = {}) {
      rangeMeters = range;
      rotateWithCar = rotate;
    },

    update(position, carObject) {
      if (!mapData.bounds) return;
      const { width, height } = canvas;
      const cx = width / 2;
      const cy = height / 2;
      const scale = width / rangeMeters;
      // A rotated map shows the corners of a larger square.
      const half = (rangeMeters / 2) * (rotateWithCar ? Math.SQRT2 : 1);
      // Forward is -Z in local space, which is "up" on the map.
      // (0, 0, -1) rotated by the car quaternion, computed without allocating a Vector3.
      const q = carObject?.quaternion;
      const forwardX = q ? -2 * (q.x * q.z + q.w * q.y) : 0;
      const forwardZ = q ? -(1 - 2 * (q.x * q.x + q.y * q.y)) : -1;
      const heading = Math.atan2(forwardX, -forwardZ);

      context.clearRect(0, 0, width, height);
      context.save();
      context.beginPath();
      context.arc(cx, cy, width / 2 - 2, 0, Math.PI * 2);
      context.clip();
      context.fillStyle = STYLE.background;
      context.fillRect(0, 0, width, height);
      if (rotateWithCar) {
        context.translate(cx, cy);
        context.rotate(-heading);
        context.translate(-cx, -cy);
      }

      const visible = new Set();
      for (let x = Math.floor((position.x - half) / CELL_SIZE); x <= Math.floor((position.x + half) / CELL_SIZE); x++) {
        for (let z = Math.floor((position.z - half) / CELL_SIZE); z <= Math.floor((position.z + half) / CELL_SIZE); z++) {
          for (const feature of cells.get(`${x}:${z}`) ?? []) visible.add(feature);
        }
      }
      const features = [...visible].sort((a, b) => a.layer - b.layer || a.order - b.order);

      context.lineCap = "round";
      context.lineJoin = "round";
      for (const feature of features) {
        const style = featureStyle(feature);
        context.beginPath();
        feature.points.forEach((point, index) => {
          const px = cx + (point.x - position.x) * scale;
          const py = cy + (point.z - position.z) * scale;
          if (index === 0) context.moveTo(px, py);
          else context.lineTo(px, py);
        });
        if (feature.fill) {
          context.closePath();
          context.fillStyle = style.fill;
          context.fill();
        } else {
          context.strokeStyle = style.stroke;
          context.lineWidth = style.width;
          context.stroke();
        }
      }

      // Player arrow (always up on a map that turns with the car).
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.translate(cx, cy);
      context.rotate(rotateWithCar ? 0 : heading);
      context.beginPath();
      context.moveTo(0, -playerRadius - 5);
      context.lineTo(playerRadius, playerRadius);
      context.lineTo(-playerRadius, playerRadius);
      context.closePath();
      context.fillStyle = STYLE.player;
      context.fill();
      context.strokeStyle = STYLE.playerOutline;
      context.lineWidth = 2;
      context.stroke();
      context.restore();

      context.fillStyle = STYLE.label;
      context.font = "11px Inter, system-ui";
      context.fillText(`${Math.round(rangeMeters)} m`, 12, height - 12);
    },
  };
}
