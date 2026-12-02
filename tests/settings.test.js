import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createSettingsSchema, createSettingsStore, SETTINGS_STORAGE_KEY } from "../client/settings.js";

const gameConfig = JSON.parse(readFileSync(new URL("../public/config/game.json", import.meta.url), "utf8"));
const presets = gameConfig.graphics.qualityPresets;

function memoryStorage(entries = {}) {
  const data = new Map(Object.entries(entries));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    data,
  };
}

const createStore = (storage = memoryStorage()) =>
  createSettingsStore(createSettingsSchema(gameConfig), { storage, presets });

test("every option has a unique key, a label and a default its own validation accepts", () => {
  const schema = createSettingsSchema(gameConfig);
  const keys = new Set();
  for (const item of schema.flatMap((section) => section.items).filter((entry) => entry.key)) {
    assert.ok(!keys.has(item.key), `duplicate key ${item.key}`);
    keys.add(item.key);
    assert.ok(item.label);
    if (item.type === "range") assert.ok(item.default >= item.min && item.default <= item.max, item.key);
    if (item.type === "select") assert.ok(item.options.some(([value]) => value === item.default), item.key);
  }
  assert.ok(keys.size >= 40, `only ${keys.size} options`);
});

test("defaults follow the default quality preset and game.json", () => {
  const store = createStore();
  const preset = presets[gameConfig.graphics.defaultQuality];
  assert.equal(store.get("quality"), gameConfig.graphics.defaultQuality);
  assert.equal(store.get("shadowMapSize"), preset.shadowMapSize);
  assert.equal(store.get("grassDensity"), preset.grassDensity);
  assert.equal(store.get("fieldOfView"), gameConfig.camera.fieldOfView);
});

test("a preset fills its options, editing one switches to custom, and values persist", () => {
  const storage = memoryStorage();
  const store = createStore(storage);
  const changes = [];
  store.onChange((key, value) => changes.push([key, value]));
  store.set("quality", "low");
  assert.equal(store.get("renderScale"), presets.low.renderScale);
  assert.equal(store.get("ao"), false);
  assert.ok(changes.some(([key]) => key === "renderScale"));

  store.set("grassDensity", 40);
  assert.equal(store.get("quality"), "custom");
  // Options outside the preset do not touch it.
  store.set("quality", "medium");
  store.set("weather", "rain");
  assert.equal(store.get("quality"), "medium");

  const reloaded = createStore(storage);
  assert.equal(reloaded.get("weather"), "rain");
  assert.equal(reloaded.get("quality"), "medium");
  assert.equal(reloaded.get("grassDensity"), presets.medium.grassDensity);
});

test("values from the UI are converted and clamped; bad stored data falls back to defaults", () => {
  const store = createStore(memoryStorage({ [SETTINGS_STORAGE_KEY]: "{not json" }));
  store.set("fieldOfView", "500");
  assert.equal(store.get("fieldOfView"), 95);
  store.set("fpsLimit", "60");
  assert.equal(store.get("fpsLimit"), 60);
  store.set("weather", "tornado");
  assert.equal(store.get("weather"), "clear");
  store.set("antialiasing", false);
  assert.equal(store.get("antialiasing"), false);
  assert.throws(() => store.set("nope", 1));

  store.reset();
  assert.equal(store.get("antialiasing"), true);
  assert.equal(store.get("fieldOfView"), gameConfig.camera.fieldOfView);
});

test("the old per-option keys are migrated once", () => {
  const store = createStore(memoryStorage({
    "pszczyna.graphics.quality": "low",
    "pszczyna.graphics.shadows": "false",
    "pszczyna.graphics.renderDistance": "1500",
    "pszczyna.environment.weather": "fog",
    "pszczyna.environment.timeFlow": "true",
  }));
  assert.equal(store.get("quality"), "low");
  assert.equal(store.get("shadows"), false);
  assert.equal(store.get("renderDistance"), 1500);
  assert.equal(store.get("weather"), "fog");
  assert.equal(store.get("timeFlow"), true);
});
