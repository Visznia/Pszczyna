import express from "express";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const app = express();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const osmRoot = root;
app.use(express.static(path.join(root, "dist")));

app.use(express.text({ type: ["application/xml", "text/xml", "text/plain"], limit: "100mb" }));

function osmFileName(requested) {
  if (typeof requested !== "string") return null;
  const name = path.basename(requested);
  if (path.extname(name).toLowerCase() !== ".osm") return null;
  return name;
}

app.get("/api/osm/files", async (_request, response) => {
  try {
    const entries = await fs.readdir(osmRoot, { withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".osm"))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    response.json({ files });
  } catch (error) {
    response.status(500).json({ error: error.message });
  }
});

app.get("/api/osm/file", async (request, response) => {
  const name = osmFileName(request.query.name);
  if (!name) return response.status(400).json({ error: "Wybierz prawidłowy plik .osm." });
  try {
    const content = await fs.readFile(path.join(osmRoot, name), "utf8");
    response.type("text/plain").send(content);
  } catch (error) {
    response.status(error.code === "ENOENT" ? 404 : 500).json({ error: error.message });
  }
});

app.put("/api/osm/file", async (request, response) => {
  const name = osmFileName(request.query.name);
  if (!name) return response.status(400).json({ error: "Wybierz prawidłowy plik .osm." });
  if (typeof request.body !== "string") return response.status(400).json({ error: "Brak zawartości XML." });
  if (!/^\s*(<\?xml[^>]*>\s*)?<osm[\s>]/.test(request.body) || !/<\/osm>\s*$/.test(request.body)) {
    return response.status(400).json({ error: "Treść nie jest dokumentem OSM (<osm>…</osm>)." });
  }
  try {
    const filePath = path.join(osmRoot, name);
    try {
      await fs.copyFile(filePath, `${filePath}.bak`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    // Write to a temporary file first so an interrupted save never truncates the original.
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(temporaryPath, request.body, "utf8");
    await fs.rename(temporaryPath, filePath);
    response.json({ ok: true, backup: `${name}.bak` });
  } catch (error) {
    response.status(error.code === "ENOENT" ? 404 : 500).json({ error: error.message });
  }
});

app.get("/health", (_request, response) => response.json({ ok: true }));

const port = Number(process.env.PORT ?? 4173);
app.listen(port, "127.0.0.1", () => {
  console.log(`Pszczyna Drive 3D: http://127.0.0.1:${port}`);
});
