const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { it } = require("node:test");
const assert = require("node:assert/strict");
const { finalTurn, bindTurnHistory, bindTurnScanFile, clearTurnScanMemory, readTurnResult } = require("../dist/dsh-turn-result");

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

function onePage(events) {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  return async before => {
    const visible = before === undefined ? sorted : sorted.filter(event => event.seq < before);
    const slice = visible.slice(-1);
    return { events: slice, hasMore: visible.length > slice.length };
  };
}

function longLog(tail) {
  const filler = Array.from({ length: 10 }, (_, seq) => ({ type: "status", data: {}, seq, time: 1 }));
  return [...filler, ...turn("a", 1, "kept", 10), ...tail];
}

it("reads a finished answer the same way in one pass and across 17 pages, including a restart", async () => {
  const events = longLog([]);
  assert.equal(finalTurn(events, "a"), "kept");
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  bindTurnScanFile(join(root, "scans.json"));
  let reads = 0;
  const dispose = bindTurnHistory("long", async before => {
    reads += 1;
    if (before === undefined && reads > 1) throw new Error("scan jumped back to the newest page");
    return onePage(events)(before);
  });
  try {
    assert.equal(await readTurnResult("long", "a"), undefined);
    const paused = reads;
    clearTurnScanMemory();
    assert.equal(await readTurnResult("long", "a"), "kept");
    assert.ok(reads > paused);
    const confirmed = reads;
    assert.equal(await readTurnResult("long", "a"), "kept");
    assert.equal(reads, confirmed);
  } finally {
    dispose();
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses a duplicate or a conflicting answer that appears after the page budget", async () => {
  const duplicate = longLog([]);
  duplicate[0] = { type: "user/message", data: { source: { kind: "user", rpcId: "a" } }, seq: 0, time: 1 };
  const conflicted = longLog([]);
  for (const event of conflicted) {
    if (event.type === "assistant/message") event.data = { ...event.data, source: { rpcId: "b" } };
  }
  assert.equal(finalTurn(duplicate, "a"), undefined);
  assert.equal(finalTurn(conflicted, "a"), undefined);
  for (const [id, events] of [["late-dup", duplicate], ["late-conflict", conflicted]]) {
    const dispose = bindTurnHistory(id, onePage(events));
    try {
      assert.equal(await readTurnResult(id, "a"), undefined);
      assert.equal(await readTurnResult(id, "a"), undefined);
    } finally {
      dispose();
    }
  }
  clearTurnScanMemory();
});
