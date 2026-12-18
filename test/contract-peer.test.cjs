const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { channelRecord, surfaceFromParts } = require("@regenic/connector-contract");

const RECORD = {
  channel: "dsh",
  kind: "user",
  direction: "outbound",
  external_id: "sess:2",
  occurred_at: "2026-08-21T00:00:00.000Z",
  actor_id: "user",
  scope_id: "sess",
  type: "message",
  text: "继续",
  request_id: "prompt-kept",
};

describe("connector contract peer", () => {
  it("requires the contract that stores request_id", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8"));
    assert.equal(pkg.peerDependencies["@regenic/connector-contract"], ">=0.3.2");
  });

  it("keeps request_id when the linked contract is compatible", () => {
    const surface = surfaceFromParts(channelRecord(RECORD).content);
    assert.equal(surface.request_id, "prompt-kept");
  });

  it("drops request_id the way contract 0.3.1 did, so that record cannot bind a run", () => {
    const record = channelRecord(RECORD);
    const parts = record.content.map((part) => {
      if (part.media_type !== "application/vnd.regenic.surface+json") return part;
      const surface = JSON.parse(part.text);
      delete surface.request_id;
      return { ...part, text: JSON.stringify(surface) };
    });
    assert.equal(surfaceFromParts(parts).request_id, undefined);
  });
});
