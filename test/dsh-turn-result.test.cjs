const { it } = require("node:test");
const assert = require("node:assert/strict");
const { finalTurn, bindTurnHistory, readTurnResult } = require("../dist/dsh-turn-result");

function turn(id, number, text, start = 0) {
  const step = { turn: number, step: 1 };
  return [
    ["turn/start", { turn: number }],
    ["step/start", step],
    ["user/message", { source: { kind: "user", rpcId: id } }],
    ["user/message", { source: { kind: "runtime-context" } }],
    ["assistant/message", { ...step, message: { role: "assistant", content: [
      { type: "reasoning", text: "private" }, { type: "text", text },
    ] } }],
    ["step/end", step],
    ["turn/end", { turn: number, reason: { kind: "completed" } }],
  ].map(([type, data], i) => ({ type, data, seq: start+i, time: 100 }));
}

it("resolves only the requested native turn across pages and restart bindings", async () => {
  const events = [...turn("a", 1, "first"), ...turn("b", 2, "second", 7)];
  const dispose = bindTurnHistory("s", async before => before === undefined
    ? { events: events.slice(3), hasMore: true } : { events: events.slice(0, before), hasMore: false });
  try {
    assert.equal(await readTurnResult("s", "a"), "first");
    assert.equal(await readTurnResult("s", "b"), "second");
    assert.equal(await readTurnResult("s", "missing"), undefined);
  } finally { dispose(); }
  assert.equal(await readTurnResult("s", "a"), undefined);
});

it("waits for the whole log when the same request appears on another page", async () => {
  const older = turn("a", 1, "old");
  const newer = turn("a", 2, "new", 7);
  assert.equal(finalTurn([...older, ...newer], "a"), undefined);
  const dispose = bindTurnHistory("dup", async before => before === undefined
    ? { events: newer, hasMore: true } : { events: older, hasMore: false });
  try {
    assert.equal(await readTurnResult("dup", "a"), undefined);
  } finally { dispose(); }
});

it("rejects incomplete, mixed, failed, or empty turns without borrowing a later answer", () => {
  const a = turn("a", 1, "answer");
  const b = turn("b", 2, "other", 7);
  for (const rows of [
    a.slice(0,-1), a.filter(e => e.seq !== 3), [...a.slice(0,-1), ...b],
    [...a, ...turn("a", 2, "duplicate", 7)], turn("a", 1, ""),
    a.map(e => e.seq === 3 ? { ...b[2], seq: 3 } : e),
    a.map(e => e.type === "assistant/message" ? { ...e, data: { ...e.data, source: { rpcId: "b" } } } : e),
    a.map(e => e.seq === 6 ? { ...e, data: { turn: 1, reason: { kind: "failed" } } } : e),
    a.map(e => e.seq === 5 ? { ...e, type: "step/start", data: { turn: 1, step: 2 } } : e),
  ]) assert.equal(finalTurn(rows, "a"), undefined);
});
