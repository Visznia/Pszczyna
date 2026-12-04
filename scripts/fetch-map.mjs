import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorldData, mergeOsmDocuments, parseOsmXml, serializeWorldData, splitIntoTiles } from "./osm-export.mjs";

// Usage: npm run fetch-map -- [plik.osm ...]
// Without arguments every default source that exists is merged (duplicates are removed by OSM id).
const DEFAULT_SOURCES = ["map_pszczyna.osm", "map.osm", "pawlowice.osm"];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(root, "public", "world-data");
const tilesDir = path.join(outputDir, "tiles");

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

const requested = process.argv.slice(2);
const candidates = (requested.length ? requested : DEFAULT_SOURCES).map((file) => path.resolve(root, file));
const sources = [];
for (const file of candidates) {
  if (await exists(file)) sources.push(file);
  else if (requested.length) throw new Error(`Nie znaleziono pliku OSM: ${file}`);
}
if (!sources.length) {
  throw new Error(`Brak plików źródłowych OSM. Oczekiwano jednego z: ${DEFAULT_SOURCES.join(", ")}`);
}

const documents = [];
for (const file of sources) {
  documents.push(parseOsmXml(await fs.readFile(file, "utf8")));
}
const data = buildWorldData(mergeOsmDocuments(documents));

const { base, tiles } = splitIntoTiles(data);
await fs.rm(tilesDir, { recursive: true, force: true });
await fs.rm(path.join(outputDir, "pszczyna-center.json"), { force: true }); // pre-tiling format
await fs.mkdir(tilesDir, { recursive: true });
const baseJson = serializeWorldData(base);
await fs.writeFile(path.join(outputDir, "base.json"), baseJson);
let tileBytes = 0;
for (const [key, tile] of tiles) {
  const json = serializeWorldData(tile);
  tileBytes += json.length;
  await fs.writeFile(path.join(tilesDir, `${key}.json`), json);
}

const megabytes = (bytes) => (bytes / 1048576).toFixed(1);
console.log(
  `Źródła: ${sources.map((file) => path.basename(file)).join(", ")}\n` +
  `Zapisano ${path.relative(root, outputDir)}: base.json ${megabytes(baseJson.length)} MB, ` +
  `${tiles.size} plików kafelków (${megabytes(tileBytes)} MB), ${base.tiles.length} kafelków łącznie\n` +
  `${data.ways.length} dróg, ${data.buildings.length} budynków, ${data.areas.length} obszarów, ` +
  `${data.trees.length} drzew, ${data.powerLines.length} linii energetycznych, ${data.pois.length} POI`
);
