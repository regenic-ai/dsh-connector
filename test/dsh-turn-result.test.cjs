const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { it } = require("node:test");
const assert = require("node:assert/strict");
const { finalTurn, finalClose, bindTurnHistory, bindTurnScanFile, clearTurnScanMemory, failTurnScanWrites, readTurnResult, readTurnClose } = require("../dist/dsh-turn-result");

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

function compactTurn(id, text, start) {
  const step = { turn: 1, step: 1 };
  return [
    ["turn/start", { turn: 1 }],
    ["step/start", step],
    ["user/message", { source: { kind: "user", rpcId: id } }],
    ["assistant/message", { ...step, message: { role: "assistant", content: [{ type: "text", text }] } }],
    ["step/end", step],
    ["turn/end", { turn: 1, reason: { kind: "completed" } }],
  ].map(([type, data], i) => ({ type, data, seq: start + i, time: 100 }));
}

function pageOf(events, size, befores) {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  return async before => {
    if (befores) befores.push(before);
    const visible = before === undefined ? sorted : sorted.filter(event => event.seq < before);
    const slice = visible.slice(-size);
    return { events: slice, hasMore: visible.length > slice.length };
  };
}

it("continues from the page just read when older history is already cached", async () => {
  const events = Array.from({ length: 16 }, (_, seq) => ({ type: "status", data: {}, seq, time: 1 }));
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  bindTurnScanFile(join(root, "scans.json"));
  const warm = bindTurnHistory("cached", pageOf(events, 3));
  try {
    assert.equal(await readTurnResult("cached", "a"), undefined);
    events.push(...compactTurn("a", "answer", 16));
    warm();
    const befores = [];
    let pause = true;
    const dispose = bindTurnHistory("cached", async before => {
      befores.push(before);
      if (before === 19 && pause) throw new Error("pause");
      return pageOf(events, 3)(before);
    });
    try {
      await assert.rejects(readTurnResult("cached", "a"), /pause/);
      assert.deepEqual(befores, [undefined, 19]);
      clearTurnScanMemory();
      pause = false;
      befores.length = 0;
      assert.equal(await readTurnResult("cached", "a"), "answer");
      assert.equal(befores[0], 19);
      assert.equal(finalTurn(events, "a"), await readTurnResult("cached", "a"));
      const confirmed = befores.length;
      assert.equal(await readTurnResult("cached", "a"), "answer");
      assert.equal(befores.length, confirmed);
    } finally { dispose(); }
  } finally {
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});

it("does not confirm across a gap or a conflicting middle page", async () => {
  const events = Array.from({ length: 16 }, (_, seq) => ({ type: "status", data: {}, seq, time: 1 }));
  events.push(...compactTurn("a", "answer", 16));
  events[17] = { type: "user/message", data: { source: { kind: "user", rpcId: "a" } }, seq: 17, time: 1 };
  events[18] = { type: "user/message", data: { source: { kind: "user", rpcId: "a" } }, seq: 18, time: 1 };
  assert.equal(finalTurn(events, "a"), undefined);
  const befores = [];
  const dispose = bindTurnHistory("conflict", async before => {
    befores.push(before);
    return pageOf(events, 3)(before);
  });
  try {
    assert.equal(await readTurnResult("conflict", "a"), undefined);
    const reads = befores.length;
    assert.equal(await readTurnResult("conflict", "a"), undefined);
    assert.equal(befores.length, reads);
  } finally { dispose(); }
  clearTurnScanMemory();

  const whole = Array.from({ length: 16 }, (_, seq) => ({ type: "status", data: {}, seq, time: 1 }));
  whole.push(...compactTurn("a", "answer", 16));
  let jumped = false;
  const asked = [];
  const gap = bindTurnHistory("hole", async before => {
    asked.push(before);
    if (before === 19 && !jumped) {
      jumped = true;
      return { events: [10, 11, 12].map(seq => ({ type: "status", data: {}, seq, time: 1 })), hasMore: true };
    }
    return pageOf(whole, 3)(before);
  });
  try {
    assert.equal(await readTurnResult("hole", "a"), undefined);
    assert.equal(asked[asked.length - 1], 19);
    const retried = asked.length;
    assert.equal(await readTurnResult("hole", "a"), "answer");
    assert.equal(asked[retried], 19);
  } finally { gap(); clearTurnScanMemory(); }
});

it("saves concurrent sessions without sharing a temp file and keeps the previous file when a write fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  const file = join(root, "scans.json");
  bindTurnScanFile(file);
  const dispose = [];
  try {
    for (let round = 0; round < 3; round++) {
      await Promise.all([0, 1, 2, 3].map(async i => {
        const id = `s${round}-${i}`;
        dispose.push(bindTurnHistory(id, onePage(turn("a", 1, "answer-" + id))));
        assert.equal(await readTurnResult(id, "a"), "answer-" + id);
      }));
    }
    const saved = JSON.parse(await readFile(file, "utf8"));
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) assert.ok(saved.sessions[`s${round}-${i}`]);
    }
    for (const close of dispose) close();
    dispose.length = 0;
    clearTurnScanMemory();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) {
        const id = `s${round}-${i}`;
        const reader = bindTurnHistory(id, async () => { throw new Error("stored result should not be read again"); });
        try {
          assert.equal(await readTurnResult(id, "a"), "answer-" + id);
        } finally { reader(); }
      }
    }
    const before = await readFile(file, "utf8");
    failTurnScanWrites(1);
    const fresh = bindTurnHistory("fresh", onePage(turn("a", 1, "fresh")));
    await assert.rejects(readTurnResult("fresh", "a"), error => error && error.code === "scan_store");
    assert.equal(await readFile(file, "utf8"), before);
    JSON.parse(before);
    failTurnScanWrites(0);
    clearTurnScanMemory();
    assert.equal(await readTurnResult("fresh", "a"), "fresh");
    fresh();
    let extra = 0;
    const again = bindTurnHistory("fresh", async () => { extra += 1; return { events: [], hasMore: false }; });
    try {
      assert.equal(await readTurnResult("fresh", "a"), "fresh");
      assert.equal(extra, 0);
    } finally { again(); }
  } finally {
    for (const close of dispose) close();
    failTurnScanWrites(0);
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});

function statusAt(seq) {
  return { type: "status", data: {}, seq, time: 1 };
}

function duplicateTail(includeEarly) {
  const events = [statusAt(0), includeEarly
    ? { type: "user/message", data: { source: { kind: "user", rpcId: "a" } }, seq: 1, time: 1 }
    : statusAt(1)];
  for (let seq = 2; seq <= 111; seq++) events.push(statusAt(seq));
  events.push(...compactTurn("a", "answer", 112));
  return events;
}

async function warmPrefix(id, events) {
  const prefix = events.slice(0, 1);
  const warm = bindTurnHistory(id, pageOf(prefix, 6));
  try {
    assert.equal(await readTurnResult(id, "seed"), undefined);
  } finally { warm(); }
}

it("does not confirm a duplicated request while another scan still has a gap", async () => {
  const events = duplicateTail(true);
  assert.equal(finalTurn(events, "a"), undefined);
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  bindTurnScanFile(join(root, "scans.json"));
  try {
    await warmPrefix("mix", events);
    const asked = [];
    const dispose = bindTurnHistory("mix", async before => {
      asked.push(before);
      return pageOf(events, 6)(before);
    });
    try {
      assert.equal(await readTurnResult("mix", "b"), undefined);
      asked.length = 0;
      assert.equal(await readTurnResult("mix", "a"), undefined);
      assert.equal(asked[0], undefined);
      clearTurnScanMemory();
      asked.length = 0;
      assert.equal(await readTurnResult("mix", "a"), undefined);
      assert.equal(await readTurnResult("mix", "a"), finalTurn(events, "a"));
    } finally { dispose(); }

    clearTurnScanMemory();
    bindTurnScanFile(join(root, "swap.json"));
    await warmPrefix("swap", events);
    const swap = bindTurnHistory("swap", pageOf(events, 6));
    try {
      assert.equal(await readTurnResult("swap", "a"), undefined);
      assert.equal(await readTurnResult("swap", "b"), undefined);
      assert.equal(await readTurnResult("swap", "a"), undefined);
    } finally { swap(); }

    clearTurnScanMemory();
    const unique = duplicateTail(false);
    assert.equal(finalTurn(unique, "a"), "answer");
    bindTurnScanFile(join(root, "unique.json"));
    await warmPrefix("only", unique);
    const calls = [];
    const once = bindTurnHistory("only", async before => {
      calls.push(before);
      return pageOf(unique, 6)(before);
    });
    try {
      let result;
      for (let i = 0; i < 4 && result !== "answer"; i++) result = await readTurnResult("only", "a");
      assert.equal(result, "answer");
      assert.equal(result, finalTurn(unique, "a"));
      const reads = calls.length;
      assert.equal(await readTurnResult("only", "a"), "answer");
      assert.equal(calls.length, reads);
    } finally { once(); }
  } finally {
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});

function holedLog(missing) {
  return [
    { type: "status", data: {}, seq: 0, time: 1 },
    missing,
    ...compactTurn("a", "answer", 2),
  ];
}

it("does not confirm a page that skipped a sequence, and re-reads the hole", async () => {
  const duplicate = { type: "user/message", data: { source: { kind: "user", rpcId: "a" } }, seq: 1, time: 1 };
  const ordinary = { type: "status", data: {}, seq: 1, time: 1 };
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  bindTurnScanFile(join(root, "scans.json"));
  try {
    for (const [id, missing, expected] of [
      ["hole-dup", duplicate, undefined],
      ["hole-plain", ordinary, "answer"],
    ]) {
      const events = holedLog(missing);
      assert.equal(finalTurn(events, "a"), expected);
      let reads = 0;
      const dispose = bindTurnHistory(id, async before => {
        reads += 1;
        if (reads === 1) return { events: events.filter(event => event.seq !== 1), hasMore: false };
        const visible = before === undefined ? events : events.filter(event => event.seq < before);
        return { events: visible, hasMore: false };
      });
      try {
        assert.equal(await readTurnResult(id, "a"), undefined);
        assert.equal(reads, 1);
        clearTurnScanMemory();
        assert.equal(await readTurnResult(id, "a"), expected);
        assert.equal(reads, 2);
        const confirmed = reads;
        assert.equal(await readTurnResult(id, "a"), expected);
        assert.equal(reads, confirmed);
      } finally { dispose(); }
    }

    const events = holedLog(ordinary);
    let calls = 0;
    const empty = bindTurnHistory("hole-empty", async before => {
      calls += 1;
      if (calls === 1) return { events: events.filter(event => event.seq !== 1), hasMore: true };
      if (calls === 2) return { events: [], hasMore: false };
      return { events, hasMore: false };
    });
    try {
      assert.equal(await readTurnResult("hole-empty", "a"), undefined);
      assert.equal(await readTurnResult("hole-empty", "a"), undefined);
      assert.equal(await readTurnResult("hole-empty", "a"), "answer");
    } finally { empty(); }
  } finally {
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});

function mixedTurn(kind) {
  const step = { turn: 1, step: 1 };
  const second = kind === undefined ? { source: { rpcId: "B" } } : { source: { kind, rpcId: "B" } };
  return [
    ["turn/start", { turn: 1 }],
    ["step/start", step],
    ["user/message", { source: { kind: "user", rpcId: "A" } }],
    ["user/message", second],
    ["assistant/message", { ...step, message: { role: "assistant", content: [{ type: "text", text: "answer" }] } }],
    ["step/end", step],
    ["turn/end", { turn: 1, reason: { kind: "completed" } }],
  ].map(([type, data], seq) => ({ type, data, seq, time: 100 }));
}

function trustedTurn(kind, id, text) {
  const step = { turn: 1, step: 1 };
  const source = kind === undefined ? { rpcId: id } : { kind, rpcId: id };
  return [
    ["turn/start", { turn: 1 }],
    ["step/start", step],
    ["user/message", { source }],
    ["user/message", { source: { kind: "runtime-context" } }],
    ["assistant/message", { ...step, message: { role: "assistant", content: [{ type: "text", text }] } }],
    ["step/end", step],
    ["turn/end", { turn: 1, reason: { kind: "completed" } }],
  ].map(([type, data], seq) => ({ type, data, seq, time: 100 }));
}

it("does not give an unowned answer to either request in a mixed turn", async () => {
  for (const kind of ["user", "retry-rpc", "user-rpc", undefined]) {
    const events = mixedTurn(kind);
    assert.equal(finalTurn(events, "A"), undefined);
    assert.equal(finalTurn(events, "B"), undefined);
    assert.equal(finalClose(events, "A"), undefined);
    assert.equal(finalClose(events, "B"), undefined);
  }
  for (const kind of ["user", "user-rpc", "retry-rpc", undefined]) {
    assert.equal(finalTurn(trustedTurn(kind, "A", "kept"), "A"), "kept");
  }
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  bindTurnScanFile(join(root, "scans.json"));
  try {
    const events = mixedTurn("retry-rpc");
    const dispose = bindTurnHistory("mixed", pageOf(events, 2));
    try {
      for (let i = 0; i < 8; i++) assert.equal(await readTurnResult("mixed", "A"), undefined);
      assert.equal(await readTurnResult("mixed", "B"), undefined);
      clearTurnScanMemory();
      for (let i = 0; i < 8; i++) assert.equal(await readTurnResult("mixed", "A"), undefined);
      assert.equal(await readTurnResult("mixed", "B"), undefined);
    } finally { dispose(); }
  } finally {
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});

it("rechecks an older confirmation that attributed a mixed turn", async () => {
  const events = mixedTurn("retry-rpc");
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  const file = join(root, "scans.json");
  await writeFile(file, JSON.stringify({
    format: 2,
    algorithm: 2,
    sessions: { old: { high: 6, reachedStart: true, events } },
    requests: { "old\u0000A": { verdict: "confirmed", upper: 6, anchor: 6, summary: "answer" } },
  }));
  bindTurnScanFile(file);
  let reads = 0;
  const dispose = bindTurnHistory("old", async () => {
    reads += 1;
    return { events, hasMore: false };
  });
  try {
    assert.equal(await readTurnResult("old", "A"), undefined);
    assert.equal(reads, 1);
    assert.equal(finalTurn(events, "A"), undefined);
    clearTurnScanMemory();
    const again = bindTurnHistory("old", async () => { throw new Error("conflict should stay cached"); });
    try {
      assert.equal(await readTurnResult("old", "A"), undefined);
    } finally { again(); }
  } finally {
    dispose();
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});

it("closes a verified failure, quiet end, and cancel without a deliverable body", async () => {
  const failed = trustedTurn("user", "A", "answer")
    .filter(event => event.type !== "assistant/message" && event.type !== "step/end")
    .map((event, seq) => ({
      ...event,
      seq,
      data: event.type === "turn/end" ? { turn: 1, reason: { kind: "failed" } } : event.data,
    }));
  assert.equal(finalTurn(failed, "A"), undefined);
  assert.deepEqual(finalClose(failed, "A"), { status: "failed", reason: "failed" });
  const quiet = trustedTurn("user", "A", "answer")
    .filter(event => event.type !== "assistant/message")
    .map((event, seq) => ({ ...event, seq }));
  assert.equal(finalTurn(quiet, "A"), undefined);
  assert.deepEqual(finalClose(quiet, "A"), { status: "completed", empty: true });
  const explicit = trustedTurn("user", "A", "QUIET");
  assert.equal(finalTurn(explicit, "A"), undefined);
  assert.deepEqual(finalClose(explicit, "A"), { status: "completed", quiet: true });
  const truncated = trustedTurn("user", "A", "半句").map(event => event.type === "turn/end"
    ? { ...event, data: { turn: 1, reason: { kind: "max-tokens" } } }
    : event);
  assert.equal(finalTurn(truncated, "A"), undefined);
  assert.deepEqual(finalClose(truncated, "A"), { status: "completed", truncated: true, reason: "max-tokens", summary: "半句" });
  const truncatedEmpty = truncated
    .filter(event => event.type !== "assistant/message")
    .map((event, seq) => ({ ...event, seq }));
  assert.deepEqual(finalClose(truncatedEmpty, "A"), { status: "completed", truncated: true, reason: "max-tokens" });
  const truncatedConflict = mixedTurn("retry-rpc").map(event => event.type === "turn/end"
    ? { ...event, data: { turn: 1, reason: { kind: "max-tokens" } } }
    : event);
  assert.equal(finalClose(truncatedConflict, "A"), undefined);
  assert.equal(finalClose(truncatedConflict, "B"), undefined);
  const cancelled = trustedTurn("user", "A", "answer").map(event => event.type === "turn/end"
    ? { ...event, data: { turn: 1, reason: { kind: "cancelled" } } }
    : event);
  assert.equal(finalTurn(cancelled, "A"), undefined);
  assert.deepEqual(finalClose(cancelled, "A"), { status: "cancelled", reason: "cancelled" });
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  bindTurnScanFile(join(root, "scans.json"));
  const dispose = bindTurnHistory("failed-turn", async () => ({ events: failed, hasMore: false }));
  try {
    assert.equal(await readTurnResult("failed-turn", "A"), undefined);
    assert.deepEqual(await readTurnClose("failed-turn", "A"), { status: "failed", reason: "failed" });
    clearTurnScanMemory();
    assert.deepEqual(await readTurnClose("failed-turn", "A"), { status: "failed", reason: "failed" });
  } finally {
    dispose();
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});

it("does not reuse an unversioned confirmation, and a current cache still hits", async () => {
  const unique = holedLog({ type: "status", data: {}, seq: 1, time: 1 });
  const duplicated = holedLog({ type: "user/message", data: { source: { kind: "user", rpcId: "a" } }, seq: 1, time: 1 });
  const root = await mkdtemp(join(tmpdir(), "dsh-turn-"));
  const file = join(root, "scans.json");
  const legacy = (id, events, summary) => JSON.stringify({
    sessions: { [id]: { high: 7, reachedStart: true, events } },
    requests: { [`${id}\u0000a`]: { verdict: "confirmed", upper: 7, anchor: 7, summary } },
  });
  try {
    await writeFile(file, legacy("old-dup", duplicated.filter(event => event.seq !== 1), "answer"));
    bindTurnScanFile(file);
    let reads = 0;
    const dispose = bindTurnHistory("old-dup", async () => {
      reads += 1;
      return { events: duplicated, hasMore: false };
    });
    try {
      assert.equal(await readTurnResult("old-dup", "a"), undefined);
      assert.equal(reads, 1);
      assert.equal(finalTurn(duplicated, "a"), undefined);
    } finally { dispose(); }

    clearTurnScanMemory();
    await writeFile(file, legacy("old-ok", unique, "answer"));
    bindTurnScanFile(file);
    failTurnScanWrites(1);
    let okReads = 0;
    const ok = bindTurnHistory("old-ok", async () => {
      okReads += 1;
      return { events: unique, hasMore: false };
    });
    try {
      await assert.rejects(readTurnResult("old-ok", "a"), error => error && error.code === "scan_store");
      assert.equal(JSON.parse(await readFile(file, "utf8")).format, undefined);
      failTurnScanWrites(0);
      clearTurnScanMemory();
      assert.equal(await readTurnResult("old-ok", "a"), "answer");
      const saved = JSON.parse(await readFile(file, "utf8"));
      assert.equal(saved.format, 2);
      assert.equal(saved.algorithm, 4);
      clearTurnScanMemory();
      const again = okReads;
      assert.equal(await readTurnResult("old-ok", "a"), "answer");
      assert.equal(okReads, again);
    } finally { ok(); }
  } finally {
    failTurnScanWrites(0);
    bindTurnScanFile(undefined);
    clearTurnScanMemory();
    await rm(root, { recursive: true, force: true });
  }
});
