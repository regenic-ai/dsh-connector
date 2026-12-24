const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SURFACE_MEDIA_TYPE } = require("@regenic/connector-contract");
const { verifyPollConnectorConformance } = require("@regenic/connector-test-utils");
const { DshCliSessionClient, DshSessionLiveHub, DshSessionPollConnector, MemoryDshRunLog } = require("../dist");

function run(seq, task, stdout) {
  return {
    run_id: `run-${seq}`,
    seq,
    task,
    stdout,
    started_at: "2026-08-21T00:00:00.000Z",
    finished_at: "2026-08-21T00:00:01.000Z",
  };
}

function createConnector(log) {
  return new DshSessionPollConnector(new DshCliSessionClient(log), {
    connector_id: "dsh-session",
    org_id: "local-owner",
    session_id: "dsh-main",
    now: () => "2026-08-21T00:00:00.000Z",
  });
}

describe("DshSessionPollConnector", () => {
  it("keeps DSH internal reminders out of chat messages", () => {
    const { classifyDshHistoryEvent } = require("../dist");
    const reminder = classifyDshHistoryEvent({
      type: "user/message",
      seq: 1,
      time: 1,
      data: {
        content: [{ type: "text", text: "<system-reminder>\n<available_skills>\n</available_skills>" }],
        source: { kind: "user" },
      },
    });
    assert.equal(reminder.record_type, "activity");
    assert.equal(reminder.purpose, "unknown");
    const sampled = classifyDshHistoryEvent({
      type: "user/message",
      seq: 2,
      time: 2,
      data: {
        content: [{ type: "text", text: "Time sampled while preparing turn 4, step 1: 2026-12-24T10:48:30+08:00[Asia/Shanghai]" }],
        source: { kind: "user" },
      },
    });
    assert.equal(sampled.record_type, "activity");
    const spoken = classifyDshHistoryEvent({
      type: "user/message",
      seq: 3,
      time: 3,
      data: {
        content: [{ type: "text", text: "每天九点调研" }],
        source: { kind: "user" },
      },
    });
    assert.equal(spoken.record_type, "message");
    assert.equal(spoken.text, "每天九点调研");
  });

  it("maps journaled CLI runs into inbound and outbound records", async () => {
    const connector = createConnector(new MemoryDshRunLog([run(0, "Hello", "Hi")]));
    const result = await connector.poll(null);

    assert.equal(result.next_cursor, "5");
    assert.deepEqual(result.poll_hint, {
      live_seeded: true,
      history_pending: false,
    });
    assert.equal(result.batch.records[0].external_id, "dsh-main:0");
    assert.equal(result.batch.records[0].type, "thread_status");
    const user = result.batch.records.find((record) => record.actor.id === "user");
    const assistant = result.batch.records.find((record) => surfaceKind(record) === "assistant");
    assert.equal(user.external_id, "dsh-main:2");
    assert.deepEqual(user.direction_tags, ["outbound"]);
    assert.equal(surfaceKind(user), "user");
    assert.equal(assistant.external_id, "dsh-main:3");
    assert.deepEqual(assistant.direction_tags, ["inbound"]);
    assert.equal(result.batch.records[result.batch.records.length - 1].external_id, "dsh-main:5");
    assert.equal(result.batch.records[result.batch.records.length - 1].type, "thread_status");
  });

  it("maps DSH web history like the harness conversation nodes", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 1,
                time: 1_724_208_000_000,
                data: {
                  role: "user",
                  content: [{ type: "text", text: "Review the form" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "user/message",
                seq: 2,
                time: 1_724_208_000_100,
                data: {
                  role: "user",
                  content: [{ type: "text", text: "Current runtime context" }],
                  source: { kind: "plugin", plugin: "dsh-agent-instructions" },
                },
              },
              {
                type: "assistant/message",
                seq: 3,
                time: 1_724_208_000_200,
                data: {
                  turn: 1,
                  step: 1,
                  message: {
                    role: "assistant",
                    content: [
                      { type: "reasoning", text: "I should inspect the diff." },
                      { type: "tool-call", id: "call_1", name: "bash", arguments: "{}" },
                    ],
                    source: { kind: "model", provider: "deepseek-official", model: "deepseek-v4-flash" },
                  },
                },
              },
              {
                type: "assistant/chunk",
                seq: 4,
                time: 1_724_208_000_300,
                data: { turn: 1, step: 2, chunk: { type: "text-delta", text: "ignore" } },
              },
              {
                type: "assistant/message",
                seq: 5,
                time: 1_724_208_000_400,
                data: {
                  turn: 1,
                  step: 2,
                  message: {
                    role: "assistant",
                    content: [
                      { type: "reasoning", text: "Ready to answer." },
                      { type: "text", text: "The form is ready to ship." },
                    ],
                    source: { kind: "model", provider: "deepseek-official", model: "deepseek-v4-flash" },
                  },
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-web",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.actor.id,
        surfaceKind(record),
        record.direction_tags,
      ]),
      [
        ["sess-web:1", "user", "user", ["outbound"]],
        ["sess-web:2", "plugin", "system", ["inbound"]],
        ["sess-web:3", "assistant", "system", ["inbound"]],
        ["sess-web:4", "assistant", "system", ["inbound"]],
        ["sess-web:5", "assistant", "assistant", ["inbound"]],
      ],
    );
    assert.equal(result.batch.records[2].type, "activity");
    assert.equal(surfaceOf(result.batch.records[2]).purpose, "unknown");
    assert.equal(result.batch.records[3].type, "activity");
    assert.equal(surfaceOf(result.batch.records[3]).native_type, "assistant/chunk");
    assert.equal(result.batch.records[3].attrs.payload.chunk.text, "ignore");
    assert.equal(result.batch.records[4].type, "message");
    assert.match(result.batch.records[4].content[0].text, /ready to ship/);
    assert.doesNotMatch(result.batch.records[4].content[0].text, /Ready to answer/);
  });

  it("surfaces ask_user_question tool calls as assistant prompts", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "assistant/message",
                seq: 10,
                time: 1_724_208_001_000,
                data: {
                  message: {
                    content: [{ type: "text", text: "我需要先确认几个关键信息才能正确实现：" }],
                  },
                },
              },
              {
                type: "tool/call",
                seq: 11,
                time: 1_724_208_001_100,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
              {
                type: "tool/call",
                seq: 12,
                time: 1_724_208_001_200,
                data: {
                  name: "ask_user_question",
                  arguments: JSON.stringify({
                    questions: [
                      {
                        id: "channel",
                        header: "发送渠道",
                        question: "日报通过什么方式发送给你？",
                        options: [
                          {
                            label: "写入本地文件（推荐）",
                            description: "每天生成一份 Markdown 日报",
                          },
                          { label: "Webhook / 邮件" },
                        ],
                      },
                      {
                        id: "scope",
                        question: "日报总结的范围是什么？",
                      },
                      {
                        question: "这一问没有编号",
                      },
                    ],
                  }),
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-ask",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceKind(record),
        surfaceOf(record).purpose,
      ]),
      [
        ["sess-ask:10", "message", "assistant", "message"],
        ["sess-ask:11", "activity", "system", "tool"],
        ["sess-ask:12", "message", "assistant", "question"],
      ],
    );
    assert.equal(surfaceOf(result.batch.records[1]).native_type, "tool/call");
    assert.match(result.batch.records[2].content[0].text, /日报通过什么方式发送给你？/);
    assert.match(result.batch.records[2].content[0].text, /写入本地文件（推荐）/);
    assert.match(result.batch.records[2].content[0].text, /日报总结的范围是什么？/);
    assert.match(result.batch.records[2].content[0].text, /这一问没有编号/);
    assert.doesNotMatch(result.batch.records[2].content[0].text, /bash/);
    assert.deepEqual(surfaceOf(result.batch.records[2]).question_ids, ["channel", "scope"]);
    assert.equal(surfaceActivity(result.batch.records[2]), "awaiting_user");
  });

  it("does not invent a working conversation when nothing is visible", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "tool/call",
                seq: 2,
                time: 1_724_208_002_100,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-empty",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.equal(result.batch.records.length, 1);
    assert.equal(result.batch.records[0].external_id, "sess-empty:2");
    assert.equal(result.batch.records[0].type, "activity");
    assert.equal(surfaceOf(result.batch.records[0]).purpose, "tool");
    assert.equal(surfaceOf(result.batch.records[0]).native_type, "tool/call");
    assert.equal(result.batch.records[0].type === "message", false);
    assert.doesNotMatch(result.batch.records[0].content[0].text, /Still working/);
    // The tool fact advances past the walked seqs and is not a session end.
    assert.equal(result.next_cursor, "2");
  });

  it("seeds an empty tip with a concrete cursor so unseeded slots free", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return { hasMore: false, events: [] };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-blank",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(result.batch.records, []);
    assert.equal(result.next_cursor, "-1");
  });

  it("keeps a tool call instead of inventing a working status", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 1,
                time: 1_724_208_002_000,
                data: {
                  content: [{ type: "text", text: "Continue" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "tool/call",
                seq: 2,
                time: 1_724_208_002_100,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-work",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceKind(record),
        surfaceActivity(record),
      ]),
      [
        ["sess-work:1", "message", "user", undefined],
        ["sess-work:2", "activity", "system", undefined],
      ],
    );
    assert.equal(surfaceOf(result.batch.records[1]).purpose, "tool");
    assert.equal(surfaceOf(result.batch.records[1]).native_type, "tool/call");
    assert.equal(surfaceOf(result.batch.records[1]).turn, undefined);
    assert.doesNotMatch(result.batch.records[1].content[0].text, /Still working/);
  });

  it("keeps a message increment without turning it into a working status", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 3,
                time: 1_724_208_002_200,
                data: {
                  content: [{ type: "text", text: "Continue" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "assistant/chunk",
                seq: 4,
                time: 1_724_208_002_300,
                data: { chunk: { type: "text-delta", text: "Deep diving" } },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-chunk",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceActivity(record),
      ]),
      [
        ["sess-chunk:3", "message", undefined],
        ["sess-chunk:4", "activity", undefined],
      ],
    );
    assert.equal(surfaceOf(result.batch.records[1]).purpose, "unknown");
    assert.equal(surfaceOf(result.batch.records[1]).native_type, "assistant/chunk");
    assert.equal(result.batch.records[1].attrs.payload.chunk.text, "Deep diving");
    assert.equal(result.batch.records[1].type === "message", false);
  });

  it("does not add a working marker when invisible labor follows a visible reply", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 1,
                time: 1_724_208_002_000,
                data: {
                  content: [{ type: "text", text: "只用一句话回复：pong" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "assistant/message",
                seq: 2,
                time: 1_724_208_002_100,
                data: {
                  message: { content: [{ type: "text", text: "pong" }] },
                },
              },
              {
                type: "tool/call",
                seq: 3,
                time: 1_724_208_002_200,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-replied",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceKind(record),
        surfaceActivity(record),
      ]),
      [
        ["sess-replied:1", "message", "user", undefined],
        ["sess-replied:2", "message", "assistant", undefined],
        ["sess-replied:3", "activity", "system", undefined],
      ],
    );
    assert.equal(surfaceOf(result.batch.records[2]).purpose, "tool");
    assert.equal(result.batch.records.some((record) => record.type === "thread_status"), false);
  });

  it("does not add a working marker after a visible assistant reply", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "assistant/reasoning",
                seq: 7,
                time: 1_724_208_003_000,
                data: {},
              },
              {
                type: "assistant/message",
                seq: 8,
                time: 1_724_208_003_100,
                data: {
                  message: { content: [{ type: "text", text: "Here is the outline." }] },
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-done",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        surfaceKind(record),
        surfaceActivity(record),
      ]),
      [
        ["sess-done:7", "system", undefined],
        ["sess-done:8", "assistant", undefined],
      ],
    );
    assert.equal(result.batch.records[0].type, "activity");
    assert.equal(surfaceOf(result.batch.records[0]).purpose, "unknown");
    assert.equal(surfaceOf(result.batch.records[0]).native_type, "assistant/reasoning");
    assert.equal(result.batch.records[1].type, "message");
  });

  it("maps DSH turn/start and turn/end as thread status, not speech", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "turn/start",
                seq: 1,
                time: 1_724_208_004_000,
                data: { turn: 1 },
              },
              {
                type: "user/message",
                seq: 2,
                time: 1_724_208_004_100,
                data: {
                  content: [{ type: "text", text: "Approve travel" }],
                  source: { kind: "user", rpcId: "req-turn-1" },
                },
              },
              {
                type: "assistant/message",
                seq: 3,
                time: 1_724_208_004_200,
                data: {
                  message: { content: [{ type: "text", text: "Looking now." }] },
                },
              },
              {
                type: "tool/call",
                seq: 4,
                time: 1_724_208_004_300,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
              {
                type: "assistant/message",
                seq: 5,
                time: 1_724_208_004_400,
                data: {
                  message: {
                    content: [{ type: "text", text: "The travel request is approved." }],
                  },
                },
              },
              {
                type: "turn/end",
                seq: 6,
                time: 1_724_208_004_500,
                data: { turn: 1, reason: { kind: "completed" } },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-turn",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceKind(record),
        surfaceActivity(record),
        surfaceOf(record).turn?.state,
        surfaceOf(record).turn?.reason,
      ]),
      [
        ["sess-turn:1", "thread_status", "system", "working", "open", undefined],
        ["sess-turn:2", "message", "user", undefined, undefined, undefined],
        ["sess-turn:3", "message", "assistant", undefined, undefined, undefined],
        ["sess-turn:4", "activity", "system", undefined, undefined, undefined],
        ["sess-turn:5", "message", "assistant", undefined, undefined, undefined],
        ["sess-turn:6", "thread_status", "system", undefined, "ended", "completed"],
      ],
    );
    assert.equal(surfaceOf(result.batch.records[0]).turn.index, 1);
    assert.equal(surfaceOf(result.batch.records[0]).turn.synthetic, undefined);
    assert.equal(surfaceOf(result.batch.records[1]).request_id, "req-turn-1");
    assert.equal(surfaceOf(result.batch.records.at(-1)).turn.index, 1);
  });

  it("does not ask session projections while translating history", async () => {
    let projections = 0;
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [turnEnd(6)],
          };
        },
        async sessionTokenUsage() {
          projections += 1;
          return { output_tokens: 10 };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-usage",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );
    const result = await connector.poll(null);
    assert.equal(projections, 0);
    assert.equal(result.next_cursor, "6");
    assert.equal(surfaceOf(result.batch.records[0]).usage, undefined);
  });

  it("keeps working after an assistant face while the DSH turn is still open", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "turn/start",
                seq: 1,
                time: 1_724_208_005_000,
                data: { turn: 1 },
              },
              {
                type: "assistant/message",
                seq: 2,
                time: 1_724_208_005_100,
                data: {
                  turn: 1,
                  message: { content: [{ type: "text", text: "Checking." }] },
                },
              },
              {
                type: "tool/call",
                seq: 3,
                time: 1_724_208_005_200,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-open-turn",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    const start = result.batch.records[0];
    const last = result.batch.records[result.batch.records.length - 1];
    assert.equal(start.type, "thread_status");
    assert.equal(surfaceActivity(start), "working");
    assert.equal(surfaceOf(start).turn.state, "open");
    assert.equal(surfaceOf(start).turn.synthetic, undefined);
    assert.equal(surfaceOf(result.batch.records[1]).turn.index, 1);
    assert.equal(surfaceOf(result.batch.records[1]).turn.state, undefined);
    assert.equal(last.type, "activity");
    assert.equal(surfaceOf(last).purpose, "tool");
    assert.equal(surfaceOf(last).native_type, "tool/call");
    assert.equal(last.external_id === start.external_id, false);
  });

  it("only accepts events after the committed seq cursor", async () => {
    const connector = createConnector(new MemoryDshRunLog([
      run(0, "Old", "Old reply"),
      run(1, "New", "New reply"),
    ]));
    const result = await connector.poll({ value: "1" });
    assert.equal(result.batch.records.length, 10);
    assert.equal(result.batch.records[0].external_id, "dsh-main:2");
    assert.equal(result.next_cursor, "11");
  });

  it("returns one history page and resumes from the cursor", async () => {
    const client = pagingHistoryClient(6, 2);
    const connector = new DshSessionPollConnector(client, {
      connector_id: "dsh-session",
      org_id: "local-owner",
      session_id: "dsh-main",
      page_size: 2,
      max_history_pages: 100,
      now: () => "2026-08-21T00:00:00.000Z",
    });

    const first = await connector.poll(null);
    assert.deepEqual(client.calls, [
      { sessionId: "dsh-main", maxMessages: 2, beforeSeq: undefined },
    ]);
    assert.deepEqual(first.batch.records, []);
    assert.equal(first.next_cursor, "-1:4");
    assert.equal(first.has_more, true);
    assert.equal(first.poll_hint.history_pending, true);

    const second = await connector.poll({ value: first.next_cursor });
    assert.equal(second.next_cursor, "-1:2");
    assert.equal(second.has_more, true);
    assert.deepEqual(client.calls[1], {
      sessionId: "dsh-main",
      maxMessages: 2,
      beforeSeq: 4,
    });

    const third = await connector.poll({ value: second.next_cursor });
    assert.deepEqual(third.batch.records.map((record) => record.external_id), [
      "dsh-main:0",
      "dsh-main:1",
    ]);
    assert.equal(third.next_cursor, "1");
    assert.notEqual(third.has_more, true);
    assert.equal(third.poll_hint.history_pending, false);
    assert.equal(client.calls.length, 3);
  });

  it("returns the requested DSH history page without using the ingest cursor", async () => {
    const client = pagingHistoryClient(6, 2);
    const connector = new DshSessionPollConnector(client, {
      connector_id: "dsh-session",
      org_id: "local-owner",
      session_id: "dsh-main",
      page_size: 2,
      now: () => "2026-08-21T00:00:00.000Z",
    });

    await connector.poll(null);
    const tail = await connector.historyPage();
    const older = await connector.historyPage({ beforeSeq: 4, maxMessages: 2 });

    assert.deepEqual(tail.events.map((event) => event.seq), [4, 5]);
    assert.equal(tail.hasMore, true);
    assert.deepEqual(older.events.map((event) => event.seq), [2, 3]);
    assert.equal(older.hasMore, true);
  });

  it("passes the reusable poll connector conformance suite", async () => {
    const connector = createConnector(new MemoryDshRunLog([run(0, "Hello", "Hi")]));
    const report = await verifyPollConnectorConformance({
      connector,
      cursor: null,
      connector_id: "dsh-session",
      source: "dsh",
    });
    assert.deepEqual(report, {
      delivery_id: report.delivery_id,
      record_count: 6,
      next_cursor: "5",
    });
  });

  it("keeps assistant text that arrives after turn/end in order", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              { type: "turn/start", seq: 1, time: 1_724_208_004_000, data: { turn: 2 } },
              {
                type: "user/message",
                seq: 2,
                time: 1_724_208_004_100,
                data: {
                  content: [{ type: "text", text: "排队的 B" }],
                  source: { kind: "user", rpcId: "prompt-b" },
                },
              },
              {
                type: "turn/end",
                seq: 3,
                time: 1_724_208_004_200,
                data: { turn: 2, reason: { kind: "completed" } },
              },
              {
                type: "assistant/message",
                seq: 4,
                time: 1_724_208_004_300,
                data: { message: { content: [{ type: "text", text: "结束后的回答" }] } },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-late",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );
    const result = await connector.poll(null);
    const records = result.batch.records;
    assert.deepEqual(records.map((record) => record.external_id), [
      "sess-late:1",
      "sess-late:2",
      "sess-late:3",
      "sess-late:4",
    ]);
    assert.equal(surfaceOf(records[1]).request_id, "prompt-b");
    assert.equal(surfaceOf(records[2]).turn.state, "ended");
    assert.equal(surfaceOf(records[2]).turn.index, 2);
    assert.equal(surfaceOf(records[3]).kind, "assistant");
    assert.equal(surfaceOf(records[3]).turn, undefined);
    assert.equal(
      records[3].content.find((part) => part.role === "body").text,
      "结束后的回答",
    );
  });

  it("keeps a later poll's turn number and does not invent one", async () => {
    let events = [
      { type: "turn/start", seq: 1, time: 1_724_208_004_000, data: { turn: 2 } },
      {
        type: "user/message",
        seq: 2,
        time: 1_724_208_004_100,
        data: {
          content: [{ type: "text", text: "排队的 B" }],
          source: { kind: "user", rpcId: "prompt-b" },
        },
      },
      {
        type: "turn/end",
        seq: 3,
        time: 1_724_208_004_200,
        data: { turn: 2, reason: { kind: "completed" } },
      },
    ];
    const connector = new DshSessionPollConnector(
      { async sessionHistory() { return { hasMore: false, events }; } },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-later",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );
    const first = await connector.poll(null);
    assert.equal(first.batch.records.some((record) => surfaceOf(record).kind === "assistant"), false);
    events = [
      ...events,
      {
        type: "assistant/message",
        seq: 4,
        time: 1_724_208_004_300,
        data: { turn: 2, message: { content: [{ type: "text", text: "结束后的回答" }] } },
      },
      {
        type: "assistant/message",
        seq: 5,
        time: 1_724_208_004_400,
        data: { message: { content: [{ type: "text", text: "没有回合号" }] } },
      },
    ];
    const second = await connector.poll({ value: first.next_cursor });
    const late = second.batch.records.find((record) => record.external_id === "sess-later:4");
    const unnumbered = second.batch.records.find((record) => record.external_id === "sess-later:5");
    assert.equal(surfaceOf(late).turn.index, 2);
    assert.equal(surfaceOf(late).turn.state, undefined);
    assert.equal(late.content.find((part) => part.role === "body").text, "结束后的回答");
    assert.equal(surfaceOf(unnumbered).turn, undefined);
  });
});

function pagingHistoryClient(count, pageSize) {
  const events = Array.from({ length: count }, (_, seq) => historyEvent(seq));
  const calls = [];
  return {
    calls,
    async sessionHistory(input) {
      calls.push({
        sessionId: input.sessionId,
        maxMessages: input.maxMessages,
        beforeSeq: input.beforeSeq,
      });
      const older = input.beforeSeq === undefined
        ? events
        : events.filter((event) => event.seq < input.beforeSeq);
      const cap = input.maxMessages ?? pageSize;
      return {
        events: older.slice(-cap),
        hasMore: older.length > cap,
      };
    },
  };
}

function surfaceKind(record) {
  return surfaceOf(record).kind;
}

function surfaceActivity(record) {
  return surfaceOf(record).activity;
}

function turnEnd(seq) {
  return {
    type: "turn/end",
    seq,
    time: 1_724_208_004_500,
    data: { turn: 1, reason: { kind: "completed" } },
  };
}

function surfaceOf(record) {
  const part = record.content.find(
    (entry) => entry.role === "metadata" && entry.media_type === SURFACE_MEDIA_TYPE,
  );
  return JSON.parse(part.text);
}

describe("assistant message request identity", () => {
  it("copies a host request id and leaves an untagged line unassociated", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "assistant/message",
                seq: 1,
                time: 1,
                data: {
                  message: { content: [{ type: "text", text: "已核对" }] },
                  source: { rpcId: "prompt-a" },
                },
              },
              {
                type: "assistant/message",
                seq: 2,
                time: 2,
                data: { message: { content: [{ type: "text", text: "没有身份" }] } },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-id",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );
    const result = await connector.poll(null);
    assert.equal(surfaceOf(result.batch.records[0]).request_id, "prompt-a");
    assert.equal(surfaceOf(result.batch.records[0]).kind, "assistant");
    assert.equal(surfaceOf(result.batch.records[0]).direction, "inbound");
    assert.equal(surfaceOf(result.batch.records[1]).request_id, undefined);
    assert.equal(result.batch.records[0].attrs.payload.source.rpcId, "prompt-a");
    assert.equal(result.batch.records[0].attrs.payload.message.content[0].text, "已核对");
  });

  it("keeps a mixed message payload and records when a large payload does not fit", async () => {
    const large = "x".repeat(9000);
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 1,
                time: 1,
                data: {
                  content: [{ type: "text", text: "带附件" }],
                  source: { kind: "user", rpcId: "prompt-a" },
                  attachment: { name: "note.txt" },
                },
              },
              {
                type: "tool/call",
                seq: 2,
                time: 2,
                data: { name: "bash", output: large },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-size",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );
    const result = await connector.poll(null);
    const user = result.batch.records[0];
    assert.equal(surfaceOf(user).kind, "user");
    assert.equal(surfaceOf(user).direction, "outbound");
    assert.equal(surfaceOf(user).purpose, "message");
    assert.equal(user.attrs.payload.attachment.name, "note.txt");
    assert.equal(user.content.some((part) => part.role === "attachment"), false);
    const tool = result.batch.records[1];
    assert.equal(tool.attrs.payload.retained, false);
    assert.equal(tool.attrs.payload.reason, "truncated");
    assert.equal(tool.attrs.payload.bytes > 8192, true);
    assert.equal(tool.attrs.payload.preview.includes(large.slice(0, 20)), true);
    assert.equal(tool.attrs.payload.content_part, "source.json");
    const attachment = tool.content.find((part) => part.role === "attachment");
    assert.equal(attachment.source_filename, "source.json");
    assert.equal(attachment.media_type, "application/json");
    const stored = Buffer.from(attachment.bytes).toString("utf8");
    assert.equal(stored.includes(large), true);
    assert.equal(JSON.parse(stored).output, large);
  });
});

it("keeps each turn's request on its own tool activity, in history and live input", async () => {
  const events = [
    { type: "assistant/message", seq: 1, time: 1, data: { message: { content: [{ type: "text", text: "甲" }] }, source: { rpcId: "req-a" } } },
    { type: "tool/call", seq: 2, time: 2, data: { id: "tool-a", name: "bash", arguments: "{\"command\":\"pwd\"}", source: { rpcId: "req-a" } } },
    { type: "assistant/message", seq: 3, time: 3, data: { message: { content: [{ type: "text", text: "乙" }] }, source: { rpcId: "req-b" } } },
    { type: "tool/call", seq: 4, time: 4, data: { id: "tool-b", name: "bash", arguments: "{\"command\":\"ls\"}", source: { rpcId: "req-b" } } },
    { type: "tool/call", seq: 5, time: 5, data: { id: "tool-only", name: "bash", arguments: "{\"command\":\"whoami\"}" } },
    { type: "turn/end", seq: 6, time: 6, data: { turn: 1, reason: { kind: "completed" }, source: { rpcId: "req-a" } } },
    { type: "tool/call", seq: 7, time: 7, data: { id: "ask-1", name: "ask_user_question", arguments: JSON.stringify({ questions: [{ id: "q", question: "继续吗" }] }), source: { rpcId: "req-b" } } },
  ];
  const hub = new DshSessionLiveHub();
  const options = {
    connector_id: "dsh-session",
    org_id: "local-owner",
    session_id: "sess-1",
    now: () => "2026-08-21T00:00:00.000Z",
    live: hub,
  };
  const history = await new DshSessionPollConnector(
    { async sessionHistory() { return { events, hasMore: false }; } },
    options,
  ).poll(null);
  for (const event of events) hub.offer("sess-1", event);
  const live = await new DshSessionPollConnector(
    { async sessionHistory() { throw new Error("live input does not read history"); } },
    options,
  ).poll({ value: "0" });
  assert.equal(live.batch.records.length, history.batch.records.length);
  for (const [index, record] of history.batch.records.entries()) {
    const replayed = surfaceOf(record);
    const streamed = surfaceOf(live.batch.records[index]);
    assert.equal(live.batch.records[index].type, record.type);
    assert.equal(streamed.request_id, replayed.request_id);
    assert.equal(streamed.purpose, replayed.purpose);
    assert.deepEqual(streamed.question_ids, replayed.question_ids);
  }
  const surfaces = history.batch.records.map(surfaceOf);
  assert.equal(history.batch.records[0].type, "message");
  assert.equal(surfaces[0].request_id, "req-a");
  assert.equal(history.batch.records[1].type, "activity");
  assert.equal(surfaces[1].request_id, "req-a");
  assert.equal(surfaces[1].purpose, "tool");
  assert.equal(surfaces[3].request_id, "req-b");
  assert.equal(history.batch.records[4].type, "activity");
  assert.equal(surfaces[4].request_id, undefined);
  assert.equal(history.batch.records[5].type, "thread_status");
  assert.equal(surfaces[5].request_id, "req-a");
  assert.equal(surfaces[6].purpose, "question");
  assert.equal(surfaces[6].request_id, "req-b");
  assert.deepEqual(surfaces[6].question_ids, ["q"]);
  assert.equal(surfaces[6].request_id === "ask-1", false);
});

function historyEvent(seq) {
  const inbound = seq % 2 === 1;
  return {
    type: inbound ? "assistant/message" : "user/message",
    seq,
    time: 1_724_208_000_000 + seq,
    data: inbound
      ? { message: { content: [{ type: "text", text: `a${seq}` }] } }
      : { content: [{ type: "text", text: `u${seq}` }], source: { kind: "user" } },
  };
}
