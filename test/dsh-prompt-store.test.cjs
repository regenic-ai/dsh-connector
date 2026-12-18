const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  DshMuxSubscriber,
  DshPromptStore,
  DshWebRpcClient,
  answerDshPrompt,
  approvalPromptId,
  dropDshPromptStore,
  dshPromptStoreFor,
  dshRespondValue,
  muxFrameFromMessage,
  parseDshPromptId,
  questionPromptId,
} = require("../dist");

describe("DSH thread prompts", () => {
  it("maps question and approval mux frames into channel-agnostic prompts", () => {
    const store = new DshPromptStore();
    const question = muxFrameFromMessage({
      type: "server-request",
      rpcId: "rpc-q",
      method: "question/requested",
      payload: {
        sessionId: "sess-1",
        questions: [
          {
            id: "mode",
            question: "Which mode?",
            options: [{ label: "Fast" }, { label: "Safe" }],
            intent: { kind: "plan-review", approve: "Safe" },
          },
        ],
      },
    });
    store.applyEnvelope(question.rpcId, question.frame);
    const listed = store.list("sess-1");
    assert.equal(listed[0].prompt_id, questionPromptId("rpc-q"));
    assert.equal(listed[0].presentation, "plan_review");
    assert.equal(listed[0].questions[0].options[1].label, "Safe");
    assert.equal(listed[0].questions[0].options[1].emphasized, true);
    assert.equal(listed[0].questions[0].options[0].emphasized, undefined);

    const partial = muxFrameFromMessage({
      type: "server-request",
      rpcId: "rpc-partial",
      method: "question/requested",
      payload: {
        sessionId: "sess-partial",
        questions: [
          { question: "No id" },
          { id: "scope", question: "With id" },
          { id: "question-1", question: "Host really sent this id" },
        ],
      },
    });
    store.applyEnvelope(partial.rpcId, partial.frame);
    const partialPrompt = store.list("sess-partial");
    assert.equal(partialPrompt.length, 1);
    assert.equal(partialPrompt[0].questions[0].prompt, "No id");
    assert.equal(partialPrompt[0].questions[0].id, undefined);
    assert.equal(partialPrompt[0].questions[0].read_only, true);
    assert.deepEqual(
      partialPrompt[0].questions.filter((item) => item.id).map((item) => item.id),
      ["scope", "question-1"],
    );
    const repeated = muxFrameFromMessage({
      type: "server-request",
      rpcId: "rpc-repeated",
      method: "question/requested",
      payload: {
        sessionId: "sess-repeated",
        questions: [
          { id: "scope", question: "第一处" },
          { id: "scope", question: "第二处" },
        ],
      },
    });
    store.applyEnvelope(repeated.rpcId, repeated.frame);
    const repeatedPrompt = store.list("sess-repeated");
    assert.equal(repeatedPrompt.length, 1);
    assert.deepEqual(repeatedPrompt[0].questions.map((item) => item.prompt), ["第一处", "第二处"]);
    assert.equal(repeatedPrompt[0].questions.every((item) => item.read_only === true && item.id === undefined), true);
    const other = muxFrameFromMessage({
      type: "server-request",
      rpcId: "rpc-other",
      method: "question/requested",
      payload: {
        sessionId: "sess-other",
        questions: [{ id: "channel", question: "另一问" }],
      },
    });
    store.applyEnvelope(other.rpcId, other.frame);
    store.applyEnvelope("done-partial", { type: "question/resolved", sessionId: "sess-partial", questionRpcId: "rpc-partial" });
    assert.equal(store.list("sess-partial").length, 0);
    assert.equal(store.list("sess-other").length, 1);
    assert.equal(store.list("sess-other")[0].questions[0].id, "channel");
    const missing = muxFrameFromMessage({
      type: "server-request",
      rpcId: "rpc-missing",
      method: "question/requested",
      payload: {
        sessionId: "sess-missing",
        questions: [{ question: "No id" }],
      },
    });
    store.applyEnvelope(missing.rpcId, missing.frame);
    const missingPrompt = store.list("sess-missing");
    assert.equal(missingPrompt.length, 1);
    assert.equal(missingPrompt[0].questions[0].prompt, "No id");
    assert.equal(missingPrompt[0].questions[0].read_only, true);
    assert.equal(missingPrompt[0].questions[0].id, undefined);

    const approval = muxFrameFromMessage({
      type: "approval/requested",
      rpcId: "rpc-a",
      sessionId: "sess-1",
      approvalId: "appr-1",
      toolName: "bash",
      reason: "Run rm -rf /tmp/x",
    });
    store.applyEnvelope(approval.rpcId, approval.frame);
    assert.equal(store.list("sess-1").length, 2);
    store.applyEnvelope("done", {
      type: "approval/resolved",
      sessionId: "sess-1",
      approvalId: "appr-1",
    });
    assert.equal(store.list("sess-1").length, 1);
    assert.deepEqual(parseDshPromptId(approvalPromptId("rpc-a", "appr-1")), {
      kind: "approval",
      rpcId: "rpc-a",
      approvalId: "appr-1",
    });
    assert.deepEqual(
      dshRespondValue("sess-1", { kind: "approval", rpcId: "rpc-a", approvalId: "appr-1" }, {
        prompt_id: approvalPromptId("rpc-a", "appr-1"),
        answers: [{ id: "decision", selected: ["Allow"] }],
      }),
      { sessionId: "sess-1", approvalId: "appr-1", outcome: "allowed-once" },
    );
  });

  it("posts a client-response to /api/respond and treats not-pending as settled", async () => {
    const calls = [];
    const client = new DshWebRpcClient({
      base_url: "http://127.0.0.1:3080",
      async fetch(url, init) {
        calls.push({ url, body: JSON.parse(init.body) });
        return {
          ok: true,
          status: 200,
          async json() {
            return { accepted: false, reason: "not-pending" };
          },
        };
      },
    });
    const receipt = await client.respond({
      rpc_id: "rpc-q",
      value: { sessionId: "sess-1", answer: { answers: [] } },
    });
    assert.equal(calls[0].url, "http://127.0.0.1:3080/api/respond");
    assert.equal(calls[0].body.type, "client-response");
    assert.equal(calls[0].body.rpcId, "rpc-q");
    assert.equal(receipt.accepted, false);
    assert.equal(receipt.reason, "not-pending");
  });

  it("feeds mux text frames into the live store", () => {
    const store = new DshPromptStore();
    const mux = new DshMuxSubscriber(
      {
        async muxConnection() {
          return {
            url: "ws://127.0.0.1:3080/api/remote.mux",
            cookie: "dsh-auth-test=api-cookie",
          };
        },
        invalidateConnection() {},
      },
      store,
      async () => ({ close() {} }),
    );
    mux.acceptMessage(JSON.stringify({
      type: "server-request",
      rpcId: "rpc-q",
      method: "question/requested",
      payload: {
        sessionId: "sess-9",
        questions: [{ id: "go", question: "Continue?" }],
      },
    }));
    assert.equal(store.list("sess-9")[0].questions[0].prompt, "Continue?");
    mux.stop();
  });

  it("reconciles a session snapshot delivered through the control stream after reconnect", async (t) => {
    const store = new DshPromptStore();
    const sockets = [];
    const notified = [];
    const mux = new DshMuxSubscriber(
      { async muxConnection() { return { url: "ws://localhost", cookie: "" }; } },
      store,
      async (callbacks) => ({
        close() {},
        send(raw) { sockets.push({ ...callbacks, frame: JSON.parse(raw) }); },
      }),
      { notify: (id) => notified.push(id), notifyReconnect() {} },
    );
    t.after(() => mux.stop());
    mux.start();
    const waitForSocket = async (index) => {
      for (let attempt = 0; attempt < 150 && !sockets[index]; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(sockets[index], "expected the mux to open its control stream");
      return sockets[index];
    };
    const receiveSnapshot = (socket, pending) => {
      assert.equal(socket.frame.endpoint, "session/control");
      socket.onMessage(JSON.stringify({
        type: "item", streamId: socket.frame.streamId,
        value: { type: "session/subscribed", sessionId: "session", pending },
      }));
    };
    const first = await waitForSocket(0);
    receiveSnapshot(first, [{
      type: "question/requested", rpcId: "old",
      questions: [{ id: "go", question: "Continue?" }],
    }]);
    assert.equal(store.snapshot("session").length, 1);
    first.onClose();
    assert.equal(store.snapshot("session"), undefined);
    const reconnected = await waitForSocket(1);
    reconnected.onMessage(JSON.stringify({
      type: "item", streamId: reconnected.frame.streamId,
      value: { type: "baseline", value: { projections: {
        session: { asOfSeq: 5, values: { userQuestions: { active: [], settled: [] } } },
      } } },
    }));
    assert.deepEqual(store.snapshot("session"), { questions_empty: true });
    receiveSnapshot(reconnected, []);
    assert.deepEqual(store.snapshot("session"), []);
    assert.deepEqual(notified, ["session", "session"]);
  });

  it("replays still-pending mux frames from session/subscribed", () => {
    const store = new DshPromptStore();
    store.applyEnvelope("", {
      type: "session/subscribed",
      sessionId: "sess-2",
      pending: [
        {
          type: "question/requested",
          rpcId: "rpc-live",
          questions: [{ id: "go", question: "Still waiting?" }],
        },
      ],
    });
    assert.equal(store.list("sess-2")[0].prompt_id, questionPromptId("rpc-live"));
  });

  it("reconciles questions only after a complete snapshot for the reconnected session", () => {
    const store = new DshPromptStore();
    const subscribed = (sessionId, pending) =>
      store.applyEnvelope("", { type: "session/subscribed", sessionId, pending });
    subscribed("session", [{
      type: "question/requested", rpcId: "old",
      questions: [{ id: "go", question: "Continue?" }],
    }]);
    assert.deepEqual(store.snapshot("session").map((prompt) => prompt.prompt_id), ["q:old"]);
    store.invalidateSnapshots();
    subscribed("other-session", []);
    subscribed("session", undefined);
    assert.equal(store.snapshot("session"), undefined);
    subscribed("session", [{ type: "unexpected" }]);
    assert.equal(store.snapshot("session"), undefined);
    subscribed("session", []);
    assert.deepEqual(store.snapshot("session"), []);
  });

  it("removes a stale live question without reporting that the answer was accepted", async () => {
    dropDshPromptStore("dsh-1");
    const store = dshPromptStoreFor("dsh-1");
    store.put("sess-1", {
      prompt_id: questionPromptId("rpc-q"),
      presentation: "choice",
      questions: [{ id: "go", prompt: "Continue?" }],
    });
    const calls = [];
    await assert.rejects(answerDshPrompt(
      { id: "dsh-1", config: { transport: "web", base_url: "http://127.0.0.1:3080" } },
      { source: "dsh", target: "sess-1" },
      {
        prompt_id: questionPromptId("rpc-q"),
        answers: [{ id: "go", selected: ["Yes"] }],
      },
      {},
      {
        async fetch(url, init) {
          calls.push({ url, body: JSON.parse(init.body) });
          return {
            ok: true,
            status: 200,
            async json() {
              return { accepted: false, reason: "not-pending" };
            },
          };
        },
      },
    ), { code: "send_failed", message: /no longer pending/ });
    assert.equal(calls[0].url, "http://127.0.0.1:3080/api/respond");
    assert.equal(calls[0].body.type, "client-response");
    assert.equal(store.list("sess-1").length, 0);
    dropDshPromptStore("dsh-1");
  });

  it("refuses a prompt that still has a question without a reply id", async () => {
    dropDshPromptStore("dsh-ro");
    const store = dshPromptStoreFor("dsh-ro");
    const frame = muxFrameFromMessage({
      type: "server-request",
      rpcId: "rpc-mixed",
      method: "question/requested",
      payload: {
        sessionId: "sess-mixed",
        questions: [
          { id: "scope", question: "可以答" },
          { question: "这道不能提交" },
        ],
      },
    });
    store.applyEnvelope(frame.rpcId, frame.frame);
    const calls = [];
    await assert.rejects(answerDshPrompt(
      { id: "dsh-ro", config: { transport: "web", base_url: "http://127.0.0.1:3080" } },
      { source: "dsh", target: "sess-mixed" },
      {
        prompt_id: questionPromptId("rpc-mixed"),
        answers: [{ id: "scope", selected: ["好"] }],
      },
      {},
      {
        async fetch(url, init) {
          calls.push({ url, body: JSON.parse(init.body) });
          return { ok: true, status: 200, async json() { return { accepted: true }; } };
        },
      },
    ), { code: "invalid_config", message: /no reply id/ });
    assert.equal(calls.length, 0);
    assert.equal(store.list("sess-mixed").length, 1);
    const other = muxFrameFromMessage({
      type: "server-request",
      rpcId: "rpc-open",
      method: "question/requested",
      payload: {
        sessionId: "sess-open",
        questions: [{ id: "channel", question: "另一问" }],
      },
    });
    store.applyEnvelope(other.rpcId, other.frame);
    assert.equal(store.list("sess-open").length, 1);
    assert.equal(store.list("sess-mixed").length, 1);
    dropDshPromptStore("dsh-ro");
  });
});
