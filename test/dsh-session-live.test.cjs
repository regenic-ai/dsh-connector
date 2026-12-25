const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { describe, it } = require("node:test");
const { WebSocketServer } = require("ws");
const {
  DshMuxSubscriber,
  DshPromptStore,
  DSH_LIVE_BUFFER_MAX,
  DshSessionLiveHub,
  DSH_CONTROL_STREAM_ID,
  DSH_EVENTS_STREAM_ID,
  DshSessionPollConnector,
  openDshMuxSocket,
} = require("../dist");

describe("DSH mux wait", () => {
  it("keeps only the newest live frames when a session is not drained", () => {
    const hub = new DshSessionLiveHub();
    for (let seq = 1; seq <= DSH_LIVE_BUFFER_MAX + 1; seq += 1) {
      hub.offer("sess-1", {
        type: "assistant/message",
        seq,
        time: seq,
        data: {},
      });
    }
    const drained = hub.drain("sess-1");
    assert.equal(drained.length, DSH_LIVE_BUFFER_MAX);
    assert.equal(drained[0].seq, 2);
    assert.equal(drained.at(-1).seq, DSH_LIVE_BUFFER_MAX + 1);
  });

  it("buffers mux session events and drains them on poll without calling history", async () => {
    const hub = new DshSessionLiveHub();
    const historyCalls = [];
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory(input) {
          historyCalls.push(input);
          return { events: [], hasMore: false };
        },
      },
      {
        connector_id: "dsh-1",
        org_id: "local-owner",
        session_id: "sess-1",
        now: () => "2026-09-02T00:00:00.000Z",
        live: hub,
      },
    );
    hub.offer("sess-1", {
      type: "assistant/message",
      seq: 11,
      time: 1_724_208_000_100,
      data: { message: { content: [{ type: "text", text: "Approved." }] } },
    });
    hub.offer("sess-1", {
      type: "plan/update",
      seq: 12,
      time: 1_724_208_000_150,
      data: { plan: "inspect" },
    });
    hub.offer("sess-1", {
      type: "turn/end",
      seq: 13,
      time: 1_724_208_000_200,
      data: { turn: 1, reason: { kind: "completed" } },
    });
    const result = await connector.poll({ value: "10" });
    assert.equal(historyCalls.length, 0);
    assert.equal(result.next_cursor, "10");
    assert.deepEqual(result.poll_hint, { live_seeded: true, history_pending: false });
    assert.equal(result.batch.delivery_id.startsWith("dsh-live:sess-1:"), true);
    assert.equal(result.batch.records[0].external_id, "sess-1:11");
    assert.equal(result.batch.records[1].external_id, "sess-1:12");
    assert.equal(result.batch.records[1].type, "activity");
    assert.equal(result.batch.records[2].external_id, "sess-1:13");
    assert.equal(result.batch.records[2].type, "thread_status");
    const again = await connector.poll({ value: "10" });
    assert.equal(historyCalls.length, 1);
    assert.equal(again.batch.records.length, 0);
  });

  it("replays a drained live tool call from history at the same identity", async () => {
    const hub = new DshSessionLiveHub();
    const tool = {
      type: "tool/call",
      seq: 4,
      time: 1_724_208_000_400,
      data: { name: "bash", arguments: "{\"command\":\"ls\"}" },
    };
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return { events: [tool], hasMore: false };
        },
      },
      {
        connector_id: "dsh-1",
        org_id: "local-owner",
        session_id: "sess-replay",
        now: () => "2026-09-02T00:00:00.000Z",
        live: hub,
      },
    );
    hub.offer("sess-replay", tool);
    const live = await connector.poll({ value: "3" });
    assert.equal(live.next_cursor, "3");
    assert.equal(live.batch.records[0].external_id, "sess-replay:4");
    assert.equal(live.batch.records[0].type, "activity");
    const replay = await connector.poll({ value: "3" });
    assert.equal(replay.next_cursor, "4");
    assert.equal(replay.batch.records.length, 1);
    assert.equal(replay.batch.records[0].external_id, live.batch.records[0].external_id);
    assert.equal(replay.batch.records[0].type, "activity");
  });

  it("wakes a waiting session on its projection changes and forwarded questions only", async () => {
    const hub = new DshSessionLiveHub();
    const store = new DshPromptStore();
    const mux = new DshMuxSubscriber(
      { async muxConnection() { return { url: "ws://localhost", cookie: "" }; } },
      store,
      async () => ({ close() {}, send() {} }),
      hub,
    );
    const seen = [];
    const dispose = hub.wait("sess-1", () => {
      seen.push("wait");
    });
    mux.acceptMessage(JSON.stringify({
      type: "item", streamId: DSH_CONTROL_STREAM_ID,
      value: { type: "projection", sessionId: "other", seq: 3, changes: [] },
    }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(seen.length, 0);
    mux.acceptMessage(JSON.stringify({
      type: "item", streamId: DSH_CONTROL_STREAM_ID,
      value: { type: "projection", sessionId: "sess-1", seq: 4, changes: [{ key: "title", val: "x" }] },
    }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    mux.acceptMessage(JSON.stringify({
      type: "item", streamId: DSH_EVENTS_STREAM_ID,
      value: {
        type: "waterfall", event: "user-questions/request", eventId: "ev-1", agentId: "sess-1",
        request: { questions: [{ id: "go", question: "Continue?" }] },
      },
    }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(seen.length, 2);
    assert.equal(store.list("sess-1").length, 1);
    dispose();
    mux.stop();
    hub.stop();
  });

  it("sends the API cookie on the official Remote Mux WebSocket", async () => {
    const server = createServer();
    const mux = new WebSocketServer({ noServer: true });
    let cookie;
    let closed;
    const closedPromise = new Promise((resolve) => {
      closed = resolve;
    });
    server.on("upgrade", (request, socket, head) => {
      cookie = request.headers.cookie;
      mux.handleUpgrade(request, socket, head, (client) => {
        client.close();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    try {
      const client = await openDshMuxSocket({
        url: `ws://127.0.0.1:${address.port}/api/remote.mux`,
        cookie: "dsh-auth-test=api-cookie",
        onMessage() {},
        onClose: closed,
      });
      await closedPromise;
      client.close();
      assert.equal(cookie, "dsh-auth-test=api-cookie");
    } finally {
      await new Promise((resolve) => mux.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
