const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { afterEach, describe, it } = require("node:test");
const { DshCliSessionClient, FileDshRunLog, MemoryDshRunLog } = require("../dist");
const { bindTurnHistory, readTurnClose } = require("../dist/dsh-turn-result");

const roots = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true })));
});

function delayedRun(calls, delayMs = 30) {
  return {
    async run(task, seq) {
      calls.push({ task, seq });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return {
        run_id: `cli-run-${seq}`,
        seq,
        task,
        stdout: `${task} answer`,
        started_at: "2026-08-21T00:00:00.000Z",
        finished_at: "2026-08-21T00:00:01.000Z",
      };
    },
  };
}

describe("DshCliSessionClient", () => {
  it("persists the caller request id and proves the exclusive CLI turn", async () => {
    const log = new MemoryDshRunLog();
    const calls = [];
    const client = new DshCliSessionClient(log, {
      async run(task, seq) {
        calls.push({ task, seq });
        return {
          run_id: "cli-run-1",
          seq,
          task,
          stdout: "CLI answer",
          started_at: "2026-08-21T00:00:00.000Z",
          finished_at: "2026-08-21T00:00:01.000Z",
        };
      },
    });

    const receipt = await client.sessionPrompt({
      sessionId: "mailbox",
      text: "Follow up",
      requestId: "prompt-kept",
    });
    assert.deepEqual(receipt, { accepted: true, rpc_id: "prompt-kept" });
    assert.deepEqual(calls, [{ task: "Follow up", seq: 0 }]);
    assert.equal((await log.list())[0].request_id, "prompt-kept");

    const history = await client.sessionHistory();
    assert.equal(history.events[2].data.source.rpcId, "prompt-kept");

    const dispose = bindTurnHistory("mailbox", async () => client.sessionHistory());
    try {
      assert.deepEqual(await readTurnClose("mailbox", "prompt-kept"), {
        status: "completed",
        summary: "CLI answer",
      });
    } finally {
      dispose();
    }
  });

  it("replays the same request id without starting another CLI run", async () => {
    const log = new MemoryDshRunLog();
    let starts = 0;
    const client = new DshCliSessionClient(log, {
      async run(task, seq) {
        starts += 1;
        return {
          run_id: `cli-run-${starts}`,
          seq,
          task,
          stdout: "CLI answer",
          started_at: "2026-08-21T00:00:00.000Z",
          finished_at: "2026-08-21T00:00:01.000Z",
        };
      },
    });

    await client.sessionPrompt({ text: "Follow up", requestId: "prompt-kept" });
    const replay = await client.sessionPrompt({ text: "Follow up", requestId: "prompt-kept" });
    assert.deepEqual(replay, { accepted: true, rpc_id: "prompt-kept" });
    assert.equal(starts, 1);
    await assert.rejects(
      () => client.sessionPrompt({ text: "Different", requestId: "prompt-kept" }),
      /already used with different content/,
    );
  });

  it("serializes concurrent CLI prompts onto unique turns", async () => {
    const log = new MemoryDshRunLog();
    const calls = [];
    const client = new DshCliSessionClient(log, delayedRun(calls));

    const [first, second] = await Promise.all([
      client.sessionPrompt({ text: "Request A", requestId: "prompt-a" }),
      client.sessionPrompt({ text: "Request B", requestId: "prompt-b" }),
    ]);
    assert.deepEqual(first, { accepted: true, rpc_id: "prompt-a" });
    assert.deepEqual(second, { accepted: true, rpc_id: "prompt-b" });
    assert.deepEqual(calls.map((call) => call.seq).sort(), [0, 1]);

    const listed = await log.list();
    assert.deepEqual(listed.map((run) => run.seq), [0, 1]);
    assert.equal(new Set(listed.map((run) => run.request_id)).size, 2);

    const history = await client.sessionHistory();
    const turns = history.events
      .filter((event) => event.type === "turn/start")
      .map((event) => event.data.turn);
    assert.deepEqual(turns, [1, 2]);
  });

  it("serializes two clients that share one journal", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-cli-serial-"));
    roots.push(root);
    const path = join(root, "runs.jsonl");
    const calls = [];
    const first = new DshCliSessionClient(new FileDshRunLog(path), delayedRun(calls));
    const second = new DshCliSessionClient(new FileDshRunLog(path), delayedRun(calls));

    await Promise.all([
      first.sessionPrompt({ text: "Request A", requestId: "prompt-a" }),
      second.sessionPrompt({ text: "Request B", requestId: "prompt-b" }),
    ]);
    assert.deepEqual(calls.map((call) => call.seq).sort(), [0, 1]);

    const replay = await second.sessionPrompt({ text: "Request A", requestId: "prompt-a" });
    assert.deepEqual(replay, { accepted: true, rpc_id: "prompt-a" });
    assert.equal(calls.length, 2);
  });

  it("rejects concurrent reuse of a request id with different content", async () => {
    const log = new MemoryDshRunLog();
    const calls = [];
    const client = new DshCliSessionClient(log, delayedRun(calls, 40));

    const results = await Promise.allSettled([
      client.sessionPrompt({ text: "Follow up", requestId: "prompt-kept" }),
      client.sessionPrompt({ text: "Different", requestId: "prompt-kept" }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
    assert.match(String(results.find((result) => result.status === "rejected").reason), /already used with different content/);
    assert.equal(calls.length, 1);
  });

  it("does not rerun a request whose CLI result is unknown", async () => {
    const log = new MemoryDshRunLog();
    await log.append({
      run_id: "prompt-kept",
      seq: 0,
      task: "Follow up",
      stdout: "",
      started_at: "2026-08-21T00:00:00.000Z",
      finished_at: "2026-08-21T00:00:00.000Z",
      request_id: "prompt-kept",
      status: "running",
    });
    let starts = 0;
    const client = new DshCliSessionClient(log, {
      async run() {
        starts += 1;
        throw new Error("should not rerun");
      },
    });

    await assert.rejects(
      () => client.sessionPrompt({ text: "Follow up", requestId: "prompt-kept" }),
      /result is unknown/,
    );
    assert.equal(starts, 0);
    assert.equal((await log.list())[0].status, "uncertain");

    const history = await client.sessionHistory();
    assert.equal(history.events.some((event) => event.type === "turn/end"), false);
  });

  it("starts a claimed request that never reached the CLI", async () => {
    const log = new MemoryDshRunLog();
    await log.append({
      run_id: "prompt-kept",
      seq: 0,
      task: "Follow up",
      stdout: "",
      started_at: "2026-08-21T00:00:00.000Z",
      finished_at: "2026-08-21T00:00:00.000Z",
      request_id: "prompt-kept",
      status: "claimed",
    });
    const calls = [];
    const client = new DshCliSessionClient(log, delayedRun(calls, 0));

    const receipt = await client.sessionPrompt({ text: "Follow up", requestId: "prompt-kept" });
    assert.deepEqual(receipt, { accepted: true, rpc_id: "prompt-kept" });
    assert.deepEqual(calls, [{ task: "Follow up", seq: 0 }]);
    assert.equal((await log.list())[0].status, "completed");
  });

  it("keeps published history seqs when a claimed request finishes later", async () => {
    const log = new MemoryDshRunLog();
    await log.append({
      run_id: "prompt-a",
      seq: 0,
      task: "Request A",
      stdout: "",
      started_at: "2026-08-21T00:00:00.000Z",
      finished_at: "2026-08-21T00:00:00.000Z",
      request_id: "prompt-a",
      status: "claimed",
    });
    const calls = [];
    const client = new DshCliSessionClient(log, delayedRun(calls, 0));
    const opened = await client.sessionHistory();
    const openedUser = opened.events.find((event) => event.data?.source?.rpcId === "prompt-a");
    assert.equal(openedUser.seq, 2);
    assert.equal(opened.events.some((event) => event.type === "turn/end"), false);

    await client.sessionPrompt({ text: "Request B", requestId: "prompt-b" });
    assert.deepEqual(calls.map((call) => call.task), ["Request A", "Request B"]);

    const history = await client.sessionHistory();
    const firstB = history.events.find((event) => event.data?.source?.rpcId === "prompt-b");
    const again = await client.sessionHistory();
    const secondB = again.events.find((event) => event.data?.source?.rpcId === "prompt-b");
    assert.equal(firstB.seq, secondB.seq);
    assert.equal(history.events.find((event) => event.type === "assistant/message" && event.data.turn === 2).seq,
      again.events.find((event) => event.type === "assistant/message" && event.data.turn === 2).seq);
  });

  it("keeps a completed CLI answer when history publish fails", async () => {
    const log = new MemoryDshRunLog();
    const original = log.appendEvents.bind(log);
    let failPublish = false;
    log.appendEvents = async (events) => {
      if (failPublish && events.some((event) => event.type === "assistant/message")) {
        failPublish = false;
        throw new Error("event log unavailable");
      }
      return original(events);
    };
    const client = new DshCliSessionClient(log, delayedRun([], 0));
    failPublish = true;
    const receipt = await client.sessionPrompt({ text: "Follow up", requestId: "prompt-kept" });
    assert.deepEqual(receipt, { accepted: true, rpc_id: "prompt-kept" });
    const stored = (await log.list())[0];
    assert.equal(stored.status, "completed");
    assert.equal(stored.stdout, "Follow up answer");

    const history = await client.sessionHistory();
    assert.equal(history.events.some((event) => event.type === "assistant/message"), true);
    assert.equal((await log.list())[0].status, "completed");
  });

  it("keeps one user message when the caller omits a request id", async () => {
    const log = new MemoryDshRunLog();
    const client = new DshCliSessionClient(log, {
      async run(task, seq) {
        return {
          run_id: `native${seq}`,
          seq,
          task,
          stdout: "CLI answer",
          started_at: "2026-08-21T00:00:00.000Z",
          finished_at: "2026-08-21T00:00:01.000Z",
        };
      },
    });

    const receipt = await client.sessionPrompt({ text: "Follow up" });
    assert.equal(receipt.rpc_id, "cli-0");
    const stored = (await log.list())[0];
    assert.equal(stored.request_id, "cli-0");
    assert.equal(stored.run_id, "cli-0");
    assert.equal(stored.native_run_id, "native0");

    const history = await client.sessionHistory();
    const users = history.events.filter((event) => event.type === "user/message");
    assert.equal(users.length, 1);
    assert.equal(users[0].data.source.rpcId, "cli-0");
  });
});
