/**
 * Adds every tunable constant of the client (see client/tuning.js) that public/config/game.json
 * does not have yet, with its code default. Values already in game.json are kept as they are.
 *
 *   npm run sync-config            writes game.json
 *   npm run sync-config -- --check exits with 1 when game.json lacks something (no write)
 */
import { readFileSync, writeFileSync } from "node:fs";

// Modules that only touch browser globals when used, not when imported; importing them
// registers their tunables.
const MODULES = [
  "world.js", "life.js", "lifeNetwork.js", "vehicles.js", "humans.js", "wildlife.js", "onFoot.js", "camera.js",
  "environment.js", "tileStreamer.js", "foliage.js", "grassField.js", "postprocessing.js", "minimap.js",
  "buildingStyle.js", "terrain.js", "roadNetwork.js", "roadsideDetails.js",
];
for (const module of MODULES) await import(new URL(`../client/${module}`, import.meta.url));
const { tunableSnapshot } = await import(new URL("../client/tuning.js", import.meta.url));

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Copies keys of `defaults` missing in `target` (recursively); returns the dotted paths added. */
function fill(target, defaults, path = "", added = []) {
  for (const [key, value] of Object.entries(defaults)) {
    const here = path ? `${path}.${key}` : key;
    if (!(key in target)) {
      target[key] = value;
      added.push(here);
    } else if (isObject(target[key]) && isObject(value)) {
      fill(target[key], value, here, added);
    }
  }
  return added;
}

/**
 * JSON with two-space indentation, but lists of plain values (colour palettes, OSM tag lists)
 * and small flat objects on one line, so the file stays readable.
 */
function formatJson(value, indent = "") {
  const inner = `${indent}  `;
  const flat = (item) => item === null || typeof item !== "object";
  if (Array.isArray(value)) {
    if (value.every(flat)) return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
    return `[\n${value.map((item) => inner + formatJson(item, inner)).join(",\n")}\n${indent}]`;
  }
  if (isObject(value)) {
    const entries = Object.entries(value);
    if (!entries.length) return "{}";
    const line = `{ ${entries.map(([key, item]) => `${JSON.stringify(key)}: ${JSON.stringify(item)}`).join(", ")} }`;
    if (entries.every(([, item]) => flat(item)) && line.length + indent.length <= 100) return line;
    return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${formatJson(item, inner)}`).join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

const configUrl = new URL("../public/config/game.json", import.meta.url);
const config = JSON.parse(readFileSync(configUrl, "utf8"));
const added = fill(config, tunableSnapshot());

if (process.argv.includes("--check")) {
  if (added.length) {
    console.error(`game.json nie zawiera: ${added.join(", ")}`);
    process.exit(1);
  }
  console.log("game.json zawiera wszystkie stałe.");
} else {
  writeFileSync(configUrl, `${formatJson(config)}\n`);
  console.log(added.length ? `Dodano do game.json: ${added.join(", ")}` : "game.json był aktualny.");
}
