const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { DshCliSessionClient, MemoryDshRunLog } = require("../dist");
const { bindTurnHistory, readTurnClose } = require("../dist/dsh-turn-result");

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
});
