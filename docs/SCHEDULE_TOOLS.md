# Expose Regenic scheduling to DSH · DSH 调度工具适配

**Implemented adapter · 适配已实现，验收未全部完成** · [Core #544](https://github.com/regenic-ai/regenic/pull/544) · [Contract and E01–E09](https://github.com/regenic-ai/regenic/blob/766ddec11d5491f0cc80597ac069bb6443960d1a/docs/en/AGENT_SCHEDULE_TOOLS.md) · [中文架构与验收标准](https://github.com/regenic-ai/regenic/blob/766ddec11d5491f0cc80597ac069bb6443960d1a/docs/zh/AGENT_SCHEDULE_TOOLS.md)

## Contract

The model interprets the request. The connector exposes available Core tools through the existing context MCP integration. Core owns mutations, triggering, destination selection and delivery. Never start a DSH timer as a fallback. A working prompt or an installed MCP configuration alone cannot prove tool access.

```mermaid
sequenceDiagram
    participant C as Core
    participant X as DSH connector
    participant M as DSH model
    C->>X: Run and trusted prompt binding
    X->>M: Context and available tool names
    M->>C: Scoped MCP tool call
    C-->>M: Typed receipt or question
    C-->>X: Run context for an actual occurrence
    X->>M: Execute once, scheduling disabled
    M-->>X: Native activity, answer and close
    X-->>C: Typed events, messages and turn evidence
```

## Implementation

1. **Capability discovery.** Extend `src/dsh-context-patch.ts` and `src/plugin.ts`. Verify a live tools/list response for the current transport, workspace and run. Advertise only supported operations from the shared schema. Keep search and read tools usable even if mutations are absent. Recheck on reconnect or credential change. Test Web, CLI and remote workspaces separately. Without a usable binding, return unsupported and a recovery action.
2. **Context.** In `src/dsh-executor.ts` handle start, continued thread, steer and answer. Include current time, time zone, selected task reference, allowed operations and whether this is an occurrence. A scheduled occurrence advertises read tools only. Recheck tools on follow-up, answer and reconnect. Bind each call to the active Core run and prompt outside free text. A shared MCP configuration must never hold a mutable global “current chat”. Keep credentials in the existing authenticated transport. Withhold write access if concurrent callers cannot be distinguished.
3. **Tool calls.** The model calls Core directly through MCP. Use references returned by Core. Preserve tool-call identity across reconnect or require a durable proposal before mutation. On timeout query the same operation. Do not generate a new create call. A tool result requiring user input reaches Agent via Core's typed question or proposal. Deduplicate mirrored native events by operation ID. Keep question replies on their original prompt. Steers get fresh Core-owned request IDs.
4. **Evidence.** `dsh-session-egress.ts` forwards the request key. `dsh-session-live.ts`, `dsh-session-poll-connector.ts` and `dsh-turn-result.ts` preserve native rpcId, session, turn, event and message identity. Tool progress, waiting, tool receipts and close are Events. Publish user-visible answers as Messages. Neither prose nor a tool receipt proves that a scheduled occurrence finished. Never attach ambiguous late text to the latest turn.
5. **Execution mode.** On a scheduled run provide the saved instruction and scoped read tools. Do not offer recursive creation. Return a supported structured outcome for report, quiet, failure, cancellation or truncation. Core persists the result and decides delivery. Keep existing journal identities and replay behavior. Publication retries must not re-execute the task.

Suggested instruction when tools are available:

> Use Regenic tools for recurring work. Ask for missing time or an ambiguous target. Report only the state in the Core receipt. Never substitute a local timer. During a scheduled occurrence perform the research once and report the outcome.

## Acceptance and fallback

| Cases | Evidence required |
| --- | --- |
| E01–E03 | Capture discovery, a real model tool call and the matching receipt. Paraphrases and clarification work. A lost response and restart leave one Core schedule and no DSH timer. |
| E04–E06 | Keep DSH and Core online with Agent closed. Capture an actual 09:00 run with its own ID, native turn and delivery. Reopen Agent twice. Confirm one report in A and none in B. Test late text, questions, quiet and failure separately. |
| E07–E09 | Modify the same task, pause and resume, switch sessions, disable MCP, reconnect, replay pages and interrupt publication. Confirm stable targets and no unsupported success or duplicate tool invocation. |

Extend `test/dsh-context-patch.test.cjs`, `test/dsh-executor.test.cjs`, `test/dsh-session-egress.test.cjs` and `test/dsh-turn-result.test.cjs`. Use a deterministic MCP server for CI. Record real Web and CLI results separately with actual module paths, pinned SHAs and redacted trace IDs. Disable availability advertisement on rollback. Preserve ordinary conversation, pending receipt reads and original report routing.

## 中文实施与验收

模型理解用户目标，连接器接入真实可用的工具。Core 负责写入、调度和投递。仅写提示词或安装 MCP 配置不能证明工具可调用。禁止在调用失败时转为 DSH 私有计划。

1. **能力发现。** 在 `dsh-context-patch.ts` 和 `plugin.ts` 以当前工作区、传输和运行实际发现的工具为准。断线、凭证变化后重新探测。缺少写入能力时保留读取，并返回明确降级原因。Web、CLI 和远程工作区分开验收。
2. **每轮上下文。** `dsh-executor.ts` 覆盖启动、续接、追加、答题和定时执行。系统说明包含时间、时区、任务引用、工具和执行模式。运行及请求身份由可信通道绑定，不从正文提取。共享 MCP 配置不得保存全局当前会话。并发归属不可靠时关闭写能力。
3. **工具回执。** 模型通过 MCP 调用 Core。重连沿用调用身份或 Core 签发的方案引用，超时只查询原操作。确认走结构化问题卡，按操作 ID 去重。追加生成新请求，答题保留原请求。未提交不得宣称已创建。
4. **消息与事件。** 发送、实时、补读与轮次证明模块保留请求、原生会话、轮次与消息身份。工具进度、回执、等待、结束是事件，可见回答是消息。无法证明归属的迟到回答不得挂到最新一轮。
5. **定时执行。** 每次实际触发只执行本次保存的指令，不开放递归建任务。报告、静默、失败、取消和截断按协议区分。发布失败只补事件，不重做任务。

**退出条件。** E01–E03 留存工具发现、真实调用、同一回执及丢回执重连证据。E04–E06 留存到点运行、原生轮次、投递和重开两次的结果，单测迟到回答与静默。E07–E09 验证改期、暂停、跨会话、MCP 缺失、翻页重放和发布中断。CI 使用可控 MCP 服务，真实 DSH Web 和 CLI 单列。回滚时关闭新能力声明，保留普通对话、待核对回执和报告原路投递。
