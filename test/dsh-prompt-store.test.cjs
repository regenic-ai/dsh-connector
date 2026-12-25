const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  DSH_CONTROL_STREAM_ID,
  DSH_EVENTS_STREAM_ID,
  DshMuxSubscriber,
  DshPromptStore,
  DshWebRpcClient,
  answerDshPrompt,
  approvalPromptId,
  continuedPromptId,
  dropDshPromptStore,
  dshPromptStoreFor,
  parseDshPromptId,
  questionPromptId,
} = require("../dist");

// Frame shapes recorded from `dsh web` @deepseek-ai/dsh@0.3.0-rc.4.
function questionWaterfall(eventId, sessionId, questions, extra = {}) {
  return {
    type: "waterfall",
    event: "user-questions/request",
    eventId,
    agentId: sessionId,
    request: { questions, ...extra },
  };
}

function item(streamId, value) {
  return JSON.stringify({ type: "item", streamId, value });
}

function liveStore() {
  const store = new DshPromptStore();
  const answered = [];
  store.eventsReady(async (eventId, value) => { answered.push({ eventId, value }); });
  store.settleEvents();
  store.controlBaseline({});
  return { store, answered };
}

function continuedRow(callId, questions, state = "continued") {
  return { callId, questions, state };
}

describe("DSH thread prompts", () => {
  it("maps forwarded question and approval waterfalls into channel-agnostic prompts", () => {
    const { store } = liveStore();
    assert.equal(store.offerWaterfall(questionWaterfall("ev-q", "sess-1", [
      {
        id: "color",
        header: "客户群",
        question: "要监控哪个客户群？",
        options: [{ label: "我来填写群名称", description: "在下方输入群名称" }],
      },
      {
        id: "mode",
        question: "Which mode?",
        options: [{ label: "Fast" }, { label: "Safe" }],
        intent: { kind: "plan-review", approve: "Safe" },
        multiSelect: true,
      },
    ])), "sess-1");
    const [prompt] = store.snapshot("sess-1");
    assert.equal(prompt.prompt_id, questionPromptId("ev-q"));
    assert.equal(prompt.presentation, "plan_review");
    assert.equal(prompt.title, "客户群");
    assert.equal(prompt.questions[0].options[0].description, "在下方输入群名称");
    assert.equal(prompt.questions[1].options[1].emphasized, true);
    assert.equal(prompt.questions[1].multi_select, true);
    assert.equal(prompt.questions[0].allow_custom, true);
    assert.equal(prompt.questions[0].allow_skip, true);
    assert.equal(prompt.questions[1].allow_custom, undefined, "a plan review takes only its option labels");
    assert.equal(prompt.questions[1].allow_skip, undefined);

    store.offerWaterfall(questionWaterfall("ev-forms", "sess-3", [
      { id: "plan", question: "按这个计划执行？", detail: "1. 导出\n2. 校验", options: [{ label: "执行" }, { label: "再改改" }], intent: { kind: "plan-review", approve: "执行" } },
    ]));
    const plan = store.snapshot("sess-3")[0];
    assert.equal(plan.detail, "1. 导出\n2. 校验");
    assert.equal(plan.questions[0].detail, "1. 导出\n2. 校验");

    store.offerWaterfall(questionWaterfall("ev-perm", "sess-4", [
      {
        id: "perm",
        question: "允许访问通讯录？",
        detail: "读取联系人姓名",
        options: [{ label: "本次允许" }, { label: "拒绝" }],
        intent: { kind: "approval", approve: "本次允许", reject: "拒绝" },
      },
    ]));
    const permission = store.snapshot("sess-4")[0];
    assert.equal(permission.presentation, "approval");
    assert.equal(permission.questions[0].options[0].emphasized, true);
    assert.equal(permission.questions[0].detail, "读取联系人姓名");
    assert.equal(permission.questions[0].allow_custom, undefined);

    store.offerWaterfall(questionWaterfall("ev-ids", "sess-2", [
      { question: "No id" },
      { id: "scope", question: "第一处" },
      { id: "scope", question: "第二处" },
      { id: "ok", question: "With id" },
    ]));
    const ids = store.snapshot("sess-2")[0].questions;
    assert.deepEqual(ids.map((question) => question.read_only === true), [true, true, true, false]);
    assert.equal(ids[3].id, "ok");

    assert.equal(store.offerWaterfall({
      type: "waterfall",
      event: "approval/request",
      eventId: "ev-a",
      agentId: "sess-1",
      request: { toolName: "bash", callId: "call-1", reason: "Run rm -rf build?" },
    }), "sess-1");
    const approval = store.snapshot("sess-1")[1];
    assert.equal(approval.prompt_id, approvalPromptId("ev-a"));
    assert.equal(approval.presentation, "approval");
    assert.equal(approval.title, "bash");
    assert.equal(approval.detail, "Run rm -rf build?");

    assert.equal(store.offerWaterfall({ type: "waterfall", event: "other/request", eventId: "x", agentId: "sess-1", request: {} }), undefined);
    assert.equal(store.offerWaterfall(questionWaterfall("ev-empty", "sess-1", [])), undefined);
    assert.equal(store.cancelEvent("ev-q"), "sess-1");
    assert.deepEqual(store.snapshot("sess-1").map((item) => item.prompt_id), ["a:ev-a"]);
    assert.deepEqual(parseDshPromptId("q:ev-1"), { kind: "question", eventId: "ev-1" });
    assert.deepEqual(parseDshPromptId("a:ev-1"), { kind: "approval", eventId: "ev-1" });
    assert.deepEqual(parseDshPromptId("c:call-1"), { kind: "continued", callId: "call-1" });
    assert.equal(parseDshPromptId("q:"), undefined);
    assert.equal(parseDshPromptId("x:1"), undefined);
  });

  it("claims a complete list only after both streams are live and the replay window closed", () => {
    const store = new DshPromptStore();
    assert.equal(store.snapshot("sess"), undefined);
    store.controlBaseline({ sess: { asOfSeq: 1, values: { userQuestions: { active: [], settled: [] } } } });
    assert.equal(store.snapshot("sess"), undefined);
    store.eventsReady(async () => {});
    store.offerWaterfall(questionWaterfall("old", "sess", [{ id: "go", question: "Continue?" }]));
    store.offerWaterfall(questionWaterfall("gone", "sess", [{ id: "go", question: "Stale?" }]));
    assert.equal(store.snapshot("sess"), undefined);
    assert.deepEqual(store.settleEvents(), []);
    assert.deepEqual(store.snapshot("sess").map((item) => item.prompt_id), ["q:old", "q:gone"]);

    store.disconnect();
    assert.equal(store.snapshot("sess"), undefined);
    assert.equal(store.responder(), undefined);
    assert.equal(store.list("sess").length, 2, "prompts stay visible while reconnecting");
    store.controlBaseline({});
    store.eventsReady(async () => {});
    store.offerWaterfall(questionWaterfall("old", "sess", [{ id: "go", question: "Continue?" }]));
    assert.deepEqual(store.settleEvents(), ["sess"]);
    assert.deepEqual(store.snapshot("sess").map((item) => item.prompt_id), ["q:old"]);
  });

  it("lists continued timed questions from the userQuestions projection", () => {
    const { store } = liveStore();
    const questions = [{ id: "pick", question: "Pick one", options: [{ label: "A" }] }];
    store.controlBaseline({
      sess: { asOfSeq: 4, values: {
        userQuestions: { active: [
          continuedRow("call-open", questions, "open"),
          continuedRow("call-late", questions),
          continuedRow("call-queued", questions),
        ], settled: [] },
        inbox: { "next-turn": [{ source: { kind: "user-question-reply", callId: "call-queued" } }], "next-step": [] },
      } },
    });
    assert.deepEqual(store.snapshot("sess").map((item) => item.prompt_id), [continuedPromptId("call-late")]);

    store.offerWaterfall(questionWaterfall("ev-late", "sess", questions, { wait: { callId: "call-late", timed: true } }));
    assert.deepEqual(store.snapshot("sess").map((item) => item.prompt_id), ["q:ev-late"]);
    store.cancelEvent("ev-late");

    assert.equal(store.controlChanges("sess", [{ key: "title", val: "x" }]), false);
    assert.equal(store.controlChanges("sess", [{ key: "inbox", val: { "next-turn": [], "next-step": [] } }]), true);
    assert.deepEqual(
      store.snapshot("sess").map((item) => item.prompt_id),
      ["c:call-late", "c:call-queued"],
    );
    store.controlChanges("sess", [{ key: "userQuestions", val: { active: [], settled: [] } }]);
    assert.deepEqual(store.snapshot("sess"), []);
  });

  it("answers a forwarded question over $events/result with the event stream's own cookie", async (t) => {
    dropDshPromptStore("dsh-ev");
    t.after(() => dropDshPromptStore("dsh-ev"));
    const store = dshPromptStoreFor("dsh-ev");
    const calls = [];
    const client = new DshWebRpcClient({
      base_url: "http://127.0.0.1:3093",
      access_token: "launch-token",
      inspectListener: async () => "local",
      createId: () => "rpc-1",
      async fetch(url, init) {
        calls.push({ url, init });
        if (url.includes("/connect?")) {
          return {
            ok: false,
            status: 302,
            headers: new Map([
              ["location", "./api/remote.mux"],
              ["set-cookie", "dsh-auth-x=answer-cookie; Path=/; HttpOnly"],
            ]),
            async json() { return null; },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() { return { type: "server-response", rpcId: "rpc-1", result: { ok: true } }; },
        };
      },
    });
    const sent = [];
    let socket;
    const mux = new DshMuxSubscriber(client, store, async (callbacks) => {
      socket = callbacks;
      return { close() {}, send(raw) { sent.push(JSON.parse(raw)); } };
    }, undefined, 0);
    t.after(() => mux.stop());
    mux.start();
    for (let attempt = 0; attempt < 100 && !socket; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    const connect = new URL(calls[0].url);
    assert.equal(connect.searchParams.get("interactions"), "answer");
    assert.equal(socket.url, "ws://127.0.0.1:3093/api/remote.mux");
    assert.equal(socket.cookie, "dsh-auth-x=answer-cookie");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(sent.map((frame) => [frame.streamId, frame.endpoint]), [
      [DSH_CONTROL_STREAM_ID, "session/control"],
      [DSH_EVENTS_STREAM_ID, "$events"],
    ]);

    socket.onMessage(item(DSH_CONTROL_STREAM_ID, { type: "baseline", value: { projections: {} } }));
    socket.onMessage(item(DSH_EVENTS_STREAM_ID, { type: "ready", clientId: "client-1", host: { home: "/h" } }));
    socket.onMessage(item(DSH_EVENTS_STREAM_ID, questionWaterfall("ev-1", "sess-1", [
      { id: "color", question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] },
    ])));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(store.snapshot("sess-1").length, 1);

    const accepted = await answerDshPrompt(
      { id: "dsh-ev", config: { transport: "web", base_url: "http://127.0.0.1:3093" } },
      { source: "dsh", target: "sess-1" },
      { prompt_id: questionPromptId("ev-1"), answers: [{ id: "color", selected: ["Blue"] }] },
      {},
      { fetch: async () => { throw new Error("must reply through the event stream's Peer"); } },
    );
    assert.deepEqual(accepted, { accepted: true });
    const reply = calls.at(-1);
    assert.equal(reply.url, "http://127.0.0.1:3093/api/$events/result");
    assert.equal(reply.init.headers.cookie, "dsh-auth-x=answer-cookie");
    assert.deepEqual(JSON.parse(reply.init.body), {
      type: "client-request",
      rpcId: "rpc-1",
      method: "$events/result",
      payload: { args: {
        clientId: "client-1",
        eventId: "ev-1",
        outcome: { kind: "result", value: { answers: [{ id: "color", selected: ["Blue"] }] } },
      } },
    });
    assert.deepEqual(store.snapshot("sess-1"), []);
  });

  it("answers an approval with a DSH approval outcome", async (t) => {
    dropDshPromptStore("dsh-ap");
    t.after(() => dropDshPromptStore("dsh-ap"));
    const store = dshPromptStoreFor("dsh-ap");
    const replies = [];
    store.eventsReady(async (eventId, value) => { replies.push({ eventId, value }); });
    store.settleEvents();
    store.controlBaseline({});
    store.offerWaterfall({
      type: "waterfall", event: "approval/request", eventId: "ev-a", agentId: "sess-1",
      request: { toolName: "bash" },
    });
    await answerDshPrompt(
      { id: "dsh-ap", config: { transport: "web", base_url: "http://127.0.0.1:3093" } },
      { source: "dsh", target: "sess-1" },
      { prompt_id: approvalPromptId("ev-a"), answers: [{ id: "decision", selected: ["Refuse"] }] },
      {},
    );
    assert.deepEqual(replies, [{ eventId: "ev-a", value: "rejected" }]);
  });

  it("answers a continued question through userQuestions/answer and reports a settled one as expired", async (t) => {
    dropDshPromptStore("dsh-c");
    t.after(() => dropDshPromptStore("dsh-c"));
    const store = dshPromptStoreFor("dsh-c");
    store.eventsReady(async () => { throw new Error("continued questions are not waterfalls"); });
    store.settleEvents();
    const questions = [{ id: "pick", question: "Pick one", options: [{ label: "A" }] }];
    const rows = (callIds) => ({ sess: { asOfSeq: 1, values: {
      userQuestions: { active: callIds.map((callId) => continuedRow(callId, questions)), settled: [] },
    } } });
    store.controlBaseline(rows(["call-1", "call-2"]));
    const calls = [];
    let result = true;
    const extras = {
      async fetch(url, init) {
        const body = JSON.parse(init.body);
        calls.push({ url, body });
        return {
          ok: true,
          status: 200,
          async json() { return { type: "server-response", rpcId: body.rpcId, result: { ok: true, value: result } }; },
        };
      },
    };
    const installation = { id: "dsh-c", config: { transport: "web", base_url: "http://127.0.0.1:3093" } };
    await answerDshPrompt(installation, { source: "dsh", target: "sess" }, {
      prompt_id: continuedPromptId("call-1"),
      answers: [{ id: "pick", selected: [], custom: "其他" }],
    }, {}, extras);
    assert.equal(calls[0].url, "http://127.0.0.1:3093/api/userQuestions/answer");
    assert.deepEqual(calls[0].body.payload.args, {
      agentId: "sess",
      callId: "call-1",
      answer: { answers: [{ id: "pick", selected: [], custom: "其他" }] },
    });
    result = false;
    await assert.rejects(answerDshPrompt(installation, { source: "dsh", target: "sess" }, {
      prompt_id: continuedPromptId("call-2"),
      answers: [{ id: "pick", selected: ["A"] }],
    }, {}, extras), { code: "send_failed", reason: "prompt_expired" });
    assert.deepEqual(store.snapshot("sess"), []);
  });

  it("refuses unknown, read-only, and disconnected answers without touching DSH", async (t) => {
    dropDshPromptStore("dsh-ro");
    t.after(() => dropDshPromptStore("dsh-ro"));
    const store = dshPromptStoreFor("dsh-ro");
    const replies = [];
    store.eventsReady(async (eventId) => { replies.push(eventId); });
    store.settleEvents();
    store.controlBaseline({});
    store.offerWaterfall(questionWaterfall("ev-mixed", "sess", [
      { id: "scope", question: "可以答" },
      { question: "这道不能提交" },
    ]));
    store.offerWaterfall(questionWaterfall("ev-ok", "sess", [{ id: "go", question: "Go?" }]));
    const installation = { id: "dsh-ro", config: { transport: "web", base_url: "http://127.0.0.1:3093" } };
    const thread = { source: "dsh", target: "sess" };
    await assert.rejects(answerDshPrompt(installation, thread, {
      prompt_id: questionPromptId("ev-missing"), answers: [{ id: "go", selected: ["Yes"] }],
    }, {}), { code: "send_failed", reason: "prompt_expired" });
    await assert.rejects(answerDshPrompt(installation, thread, {
      prompt_id: questionPromptId("ev-mixed"), answers: [{ id: "scope", selected: ["好"] }],
    }, {}), { code: "invalid_config", message: /no reply id/ });
    store.disconnect();
    await assert.rejects(answerDshPrompt(installation, thread, {
      prompt_id: questionPromptId("ev-ok"), answers: [{ id: "go", selected: ["Yes"] }],
    }, {}), { code: "send_failed", message: /reconnecting/ });
    assert.deepEqual(replies, []);
    assert.equal(store.list("sess").length, 2);
  });

  it("reopens both streams when the event stream ends and stops claiming a complete list", async (t) => {
    const store = new DshPromptStore();
    const sockets = [];
    const notified = [];
    const mux = new DshMuxSubscriber(
      {
        async muxConnection() { return { url: "ws://localhost", cookie: "" }; },
        async remoteEventResult() {},
      },
      store,
      async (callbacks) => {
        const record = { ...callbacks, closed: false, frames: [] };
        sockets.push(record);
        return { close() { record.closed = true; }, send(raw) { record.frames.push(JSON.parse(raw)); } };
      },
      { notify: (id) => notified.push(id), notifyReconnect: () => notified.push("*") },
      0,
    );
    t.after(() => mux.stop());
    mux.start();
    const waitForSocket = async (index) => {
      for (let attempt = 0; attempt < 150 && !sockets[index]?.frames.length; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(sockets[index], "expected the mux to open its streams");
      return sockets[index];
    };
    const first = await waitForSocket(0);
    first.onMessage(item(DSH_CONTROL_STREAM_ID, { type: "baseline", value: { projections: {} } }));
    first.onMessage(item(DSH_EVENTS_STREAM_ID, { type: "ready", clientId: "c-1", host: { home: "/h" } }));
    first.onMessage(item(DSH_EVENTS_STREAM_ID, questionWaterfall("ev-1", "sess", [{ id: "go", question: "Go?" }])));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(store.snapshot("sess").length, 1);
    first.onMessage(JSON.stringify({
      type: "error", streamId: DSH_EVENTS_STREAM_ID,
      error: { code: "gateway/interactions-forbidden", message: "no" },
    }));
    assert.equal(first.closed, true);
    assert.equal(store.snapshot("sess"), undefined);
    const second = await waitForSocket(1);
    assert.deepEqual(second.frames.map((frame) => frame.endpoint), ["session/control", "$events"]);
    assert.ok(notified.includes("sess"));
  });
});
