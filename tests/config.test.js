import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mergeInPlace, tunable, tunableSnapshot } from "../client/tuning.js";

test("game.json holds every tunable constant of the client", () => {
  // Exits with 1 (and throws here) when a tunable is missing from game.json.
  const script = fileURLToPath(new URL("../scripts/sync-config.mjs", import.meta.url));
  execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" });
});

test("config values merge in place: nested objects, Sets, arrays and hex colours", () => {
  const kinds = new Set(["a"]);
  const palette = [0x112233];
  const target = { kinds, palette, style: { color: 0xffffff, width: 2 }, colors: { grass: 0x00ff00 }, speed: 3 };
  mergeInPlace(target, {
    kinds: ["b", "c"],
    palette: ["#aabbcc", "#000001"],
    style: { color: "#102030" },
    colors: { meadow: "#0000ff" },
    speed: 5,
  });
  assert.equal(target.kinds, kinds);
  assert.deepEqual([...kinds], ["b", "c"]);
  assert.equal(target.palette, palette);
  assert.deepEqual(palette, [0xaabbcc, 1]);
  assert.deepEqual(target.style, { color: 0x102030, width: 2 });
  assert.equal(target.colors.meadow, 0x0000ff);
  assert.equal(target.speed, 5);

  const styles = { major: new Set(["primary"]) };
  mergeInPlace(styles, { dirt: ["track"] });
  assert.ok(styles.dirt instanceof Set && styles.dirt.has("track"));
});

test("a tunable's snapshot writes Sets as arrays and colours as hex strings", () => {
  tunable("testOnly.section", { kinds: new Set(["x"]), fenceColors: [0x0a0b0c], size: 4 });
  const snapshot = tunableSnapshot().testOnly.section;
  assert.deepEqual(snapshot, { kinds: ["x"], fenceColors: ["#0a0b0c"], size: 4 });
});
