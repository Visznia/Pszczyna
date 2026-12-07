/**
 * Tunable constants overridable from `public/config/game.json`.
 *
 * A module declares its constants once with `tunable(path, defaults)` and keeps using the
 * returned object. `applyGameConfig(gameConfig)` (called by main.js and by the tile worker
 * before anything is built) merges the config section at `path` into it **in place**: nested
 * objects are merged key by key, arrays and Sets get their contents replaced, so references
 * that modules hold stay valid. Keys missing from the config keep the code defaults, so tests
 * and a partial game.json work. Sets are written as arrays in JSON.
 *
 * Colours are written as "#rrggbb" strings in JSON. Where the code default is a number
 * (0xrrggbb), the string is turned back into that number, so code comparing or hashing colours
 * keeps working.
 */

const registry = new Map();
let appliedConfig = null;

/**
 * Registers `defaults` under a dotted config path and returns it (overridden if a config is
 * already applied). `onApply(values)` recomputes values derived from it: it runs now and after
 * every applyGameConfig.
 */
export function tunable(path, defaults, onApply = null) {
  registry.set(path, { defaults, onApply });
  if (appliedConfig) applyEntry(path, defaults, onApply, appliedConfig);
  else onApply?.(defaults);
  return defaults;
}

/** Merges every registered tunable with its section of the game config. */
export function applyGameConfig(gameConfig) {
  appliedConfig = gameConfig ?? {};
  for (const [path, { defaults, onApply }] of registry) applyEntry(path, defaults, onApply, appliedConfig);
}

/**
 * All registered tunables as plain JSON (Sets become arrays): used by scripts/sync-config.mjs
 * to write game.json. Numbers under a key naming colours (`color(s)`, `tint(s)`, `palette(s)`)
 * are written as "#rrggbb".
 */
export function tunableSnapshot() {
  const out = {};
  for (const [path, { defaults }] of registry) {
    const keys = path.split(".");
    let node = out;
    for (const key of keys.slice(0, -1)) node = node[key] ??= {};
    node[keys.at(-1)] = toJson(defaults, false);
  }
  return out;
}

const COLOR_KEY = /(colou?rs?|tints?|palettes?)$/i;

function applyEntry(path, target, onApply, config) {
  let section = config;
  for (const key of path.split(".")) section = section?.[key];
  if (section !== undefined) mergeInPlace(target, section);
  onApply?.(target);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Set);
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** A "#rrggbb" string becomes a number when the value it replaces (`like`) is a number. */
function asTyped(value, like) {
  if (typeof like === "number" && typeof value === "string" && HEX_COLOR.test(value)) return parseInt(value.slice(1), 16);
  return value;
}

/** Deep merge of `source` into `target`, keeping the identity of nested objects, arrays and Sets. */
export function mergeInPlace(target, source) {
  if (!isPlainObject(source)) return target;
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (current instanceof Set && Array.isArray(value)) {
      current.clear();
      for (const item of value) current.add(item);
    } else if (Array.isArray(current) && Array.isArray(value)) {
      const like = current[0];
      current.length = 0;
      current.push(...structuredClone(value).map((item) => asTyped(item, like)));
    } else if (isPlainObject(current) && isPlainObject(value)) {
      mergeInPlace(current, value);
    } else if (current === undefined && Array.isArray(value) && Object.values(target).some((item) => item instanceof Set)) {
      // A new list among Sets (e.g. another road style's types) is a Set too.
      target[key] = new Set(value);
    } else if (current === undefined && isPlainObject(value)) {
      // A new entry (e.g. another land use): numbers in it follow a sibling's types.
      const sibling = Object.values(target).find(isPlainObject);
      const copy = structuredClone(value);
      if (sibling) for (const [field, item] of Object.entries(copy)) copy[field] = asTyped(item, sibling[field]);
      target[key] = copy;
    } else {
      const like = current ?? Object.values(target).find((item) => typeof item === "number");
      target[key] = Array.isArray(value) ? structuredClone(value) : asTyped(value, like);
    }
  }
  return target;
}

function toJson(value, colour) {
  if (value instanceof Set) return [...value];
  if (Array.isArray(value)) return value.map((item) => toJson(item, colour));
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJson(item, colour || COLOR_KEY.test(key))]));
  }
  if (colour && typeof value === "number" && Number.isInteger(value)) return `#${value.toString(16).padStart(6, "0")}`;
  return value;
}
