import assert from "node:assert/strict";
import test from "node:test";
import {
  PROPS, baleGeometry, benchGeometry, huntingStandGeometry, litterBinGeometry, mailboxGeometry, wheelieBinGeometry, woodpileGeometry,
} from "../client/props.js";

test("props are single coloured meshes standing on the ground at a believable size", () => {
  const expected = [
    [wheelieBinGeometry(PROPS.binLids[1]), 0.9, 1.2],
    [mailboxGeometry(), 1.3, 1.6],
    [woodpileGeometry(), 1.0, 1.5],
    [benchGeometry(), 0.7, 1.0],
    [litterBinGeometry(), 0.8, 1.2],
    [baleGeometry(false), 1.4, 1.6],
    [baleGeometry(true), 1.4, 1.6],
    [huntingStandGeometry(), 4.8, 5.6],
  ];
  for (const [geometry, low, high] of expected) {
    geometry.computeBoundingBox();
    const { min, max } = geometry.boundingBox;
    assert.ok(min.y > -0.05, `stands on the ground (${min.y})`);
    assert.ok(max.y >= low && max.y <= high, `height ${max.y} in [${low}, ${high}]`);
    assert.ok(geometry.attributes.color && geometry.attributes.normal);
    assert.equal(geometry.attributes.uv, undefined);
  }
});
