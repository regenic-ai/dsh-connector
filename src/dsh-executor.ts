import { readTurnClose, type TurnClose } from "./dsh-turn-result";
import {
  handleFromWait,
  parseConversationThread,
  prepareLocalAgentStart,
  waitFromAbsentee,
  type ExecutorContext,
  type ExecutorResumeInput,
  type ExecutorRunHandle,
  type ExecutorStartInput,
  type JsonValue,
  type TaskExecutor,
  type ThreadPrompt,
  type WorkRun,
} from "@regenic/connector-contract";
import { dshLocaleTables } from "./locales";
import { resolveOperatorDshBaseUrl } from "./dsh-url";
import {
  dshScheduleInstruction,
  dshScheduleRef,
  ensureDshContextPatch,
  listDshContextTools,
  readManagedDshContextAccess,
} from "./dsh-context-patch";
import {
  dshUsageCheckpoint,
  rememberDshUsageBaseline,
  restoreDshUsageBaseline,
  takeDshRunUsage,
} from "./dsh-run-usage";
import { cancelBoundDshSession } from "./dsh-session-driver";

export const DSH_PROMPT_FIELD = "prompt";
export const DSH_SKILL_FIELD = "skill";
/** @deprecated Use DSH_PROMPT_FIELD. */
export const DSH_INSTRUCTION_FIELD = DSH_PROMPT_FIELD;

export function dshConfigText(
  config: Record<string, JsonValue> | undefined,
  ...keys: string[]
): string {
  for (const key of keys) {
    const value = config?.[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

export function dshPromptOf(config: Record<string, JsonValue> | undefined): string {
  return dshConfigText(config, DSH_PROMPT_FIELD, "instruction");
}

export function dshSkillOf(config: Record<string, JsonValue> | undefined): string {
  return dshConfigText(config, DSH_SKILL_FIELD);
}

/** @deprecated Use dshPromptOf. */
export function dshInstructionOf(
  config: Record<string, JsonValue> | undefined,
): string {
  return dshPromptOf(config);
}

export function composeDshStdin(input: {
  skill?: string;
  prompt?: string;
  instruction?: string;
  evidence_text: string;
}): string {
  const skill = input.skill?.trim() ?? "";
  const prompt = (input.prompt ?? input.instruction)?.trim() ?? "";
  const blocks = [
    ...(skill ? [`SKILL ${skill}`] : []),
    ...(prompt ? [prompt] : []),
  ];
  if (blocks.length === 0) {
    return input.evidence_text;
  }
  return [...blocks, "", "WORK", input.evidence_text].join("\n");
}

export const dshTaskExecutor: TaskExecutor = {
  executor_type: "dsh",

  capabilities() {
    return {
      start: true,
      resume: true,
      status: true,
      prompts: true,
      steer: true,
      continue: true,
      local_workspace: true,
      wait: true,
      // Require proof on each observation, never trust a session-level exit.
      output_proven: false,
    };
  },

  async contextSelfServe(ctx: ExecutorContext) {
    return dshCanReadLocalWorkspace(ctx.env) && Boolean(ctx.writeWorkFiles);
  },

  locales() {
    return dshLocaleTables;
  },

  catalog() {
    return {
      executor_type: "dsh",
      label: "executor.label",
      description: "executor.description",
      source: "dsh",
      attach: "absentee",
      agent: true,
      fields: [
        {
          key: DSH_SKILL_FIELD,
          label: "executor.field.skill",
          kind: "text",
          hint: "executor.field.skill.hint",
          placeholder: { literal: "review" },
        },
      ],
    };
  },

  async start(input: ExecutorStartInput, ctx: ExecutorContext) {
    const local = dshCanReadLocalWorkspace(ctx.env);
    const access = input.conversation?.access;
    const selfServe = access?.agent_key && input.conversation?.task
      ? (await ensureDshContextPatch(access, ctx.env).catch(() => ({ ready: false }))).ready
      : false;
    const tools = selfServe && access
      ? await listDshContextTools(access)
      : { names: [], schedule: false };
    const prepared = await prepareLocalAgentStart(input, ctx, {
      local,
      self_serve: selfServe,
      ...(selfServe && access?.run_id ? { self_serve_fields: { run_id: access.run_id } } : {}),
    });
    const occurrence = input.mode === "unattended";
    const prompt = [
      input.task_instruction,
      selfServe ? dshScheduleInstruction({
        tools,
        run_id: access?.run_id,
        occurrence,
        timezone: typeof input.recipe.executor_config?.timezone === "string"
          ? input.recipe.executor_config.timezone
          : undefined,
        schedule_ref: dshScheduleRef(input.recipe.executor_config as Record<string, unknown> | undefined),
      }) : "",
    ].filter(Boolean).join("\n\n");
    const stdin = composeDshStdin({
      skill: dshSkillOf(input.recipe.executor_config),
      prompt,
      evidence_text: prepared.evidence_text,
    });
    const prior = input.continue_thread_id?.trim();
    if (prior) {
      const thread = parseConversationThread(prior);
      await ctx.writeStdin(thread, stdin);
      if (input.run_id) {
        await rememberDshUsageBaseline(thread.target, input.run_id, { refresh: true });
      }
      const checkpoint = input.run_id
        ? dshUsageCheckpoint(thread.target, input.run_id)
        : undefined;
      return {
        external_run_id: prior,
        agent_thread_id: prior,
        status: "running" as const,
        ...(checkpoint ? { checkpoint } : {}),
      };
    }
    const withTask = (await ctx.sysoutCreateWithTask?.()) === true;
    const thread = await ctx.spawnSysout({
      ...prepared.spawn,
      ...(withTask ? { text: stdin } : {}),
    });
    const sysoutId = `${thread.source}:${thread.target}`;
    if (!withTask) {
      await ctx.writeStdin(thread, stdin);
    }
    if (input.run_id) {
      await rememberDshUsageBaseline(thread.target, input.run_id, { refresh: true });
    }
    const checkpoint = input.run_id
      ? dshUsageCheckpoint(thread.target, input.run_id)
      : undefined;
    return {
      external_run_id: sysoutId,
      agent_thread_id: sysoutId,
      status: "running" as const,
      ...(checkpoint ? { checkpoint } : {}),
    };
  },

  async resume(input: ExecutorResumeInput, ctx: ExecutorContext) {
    const followUp = input.input?.trim();
    if (followUp) {
      const sysoutId = input.run.agent_thread_id ?? input.run.external_run_id;
      if (!sysoutId) {
        throw new Error("DSH executor cannot take more input");
      }
      const access = await readManagedDshContextAccess(ctx.env);
      const tools = access
        ? await listDshContextTools(access)
        : { names: [], schedule: false };
      const occurrence = input.run.run_mode === "unattended" || input.run.trigger_kind === "pull";
      await ctx.writeStdin(
        parseConversationThread(sysoutId),
        `${followUp}\n\n${dshScheduleInstruction({
          tools,
          run_id: input.run.id,
          occurrence,
          schedule_ref: dshScheduleRef(input.recipe.executor_config as Record<string, unknown> | undefined),
        })}`,
      );
    } else {
      const access = await readManagedDshContextAccess(ctx.env);
      if (access) await listDshContextTools(access);
    }
    if (input.answer) {
      const sysoutId = input.run.agent_thread_id ?? input.run.external_run_id;
      if (!sysoutId || !ctx.answerPrompt) {
        throw new Error("DSH executor cannot answer this prompt");
      }
      const accepted = await ctx.answerPrompt(
        parseConversationThread(sysoutId),
        input.answer,
      );
      if (!accepted.accepted) {
        throw new Error("DSH rejected the prompt answer");
      }
    }
    const run = input.answer
      ? { ...input.run, prompts: input.run.prompts?.filter((prompt) => prompt.prompt_id !== input.answer?.prompt_id) }
      : input.run;
    const handle = await this.status(run, ctx);
    if (!input.answer || handle.prompts !== undefined) return handle;
    const remaining = new Map(
      [...(run.prompts ?? []), ...(handle.prompt_updates ?? [])]
        .map((prompt) => [prompt.prompt_id, prompt]),
    );
    return { ...handle, prompts: [...remaining.values()] };
  },

  async cancel(run: WorkRun, ctx: ExecutorContext): Promise<ExecutorRunHandle> {
    const sysoutId = run.agent_thread_id ?? run.external_run_id;
    if (!sysoutId) {
      throw new Error("DSH executor cannot cancel a run without a session");
    }
    const thread = parseConversationThread(sysoutId);
    await cancelBoundDshSession(thread.target, ctx.installation_id);
    return {
      external_run_id: sysoutId,
      agent_thread_id: sysoutId,
      status: "cancelled",
      request_closed: true,
      result: { summary: "cancelled", kind: "error", reason: "cancelled" },
      prompts: [],
      transcript: {
        kind: "system",
        text: "",
        turn: { state: "ended", ok: false, reason: "cancelled" },
      },
    };
  },

  async status(run: WorkRun, ctx: ExecutorContext): Promise<ExecutorRunHandle> {
    const sysoutId = run.agent_thread_id ?? run.external_run_id;
    if (!sysoutId) {
      return {
        external_run_id: run.id,
        status: run.status === "waiting_human" ? "waiting_human" : "running",
      };
    }
    let thread;
    try {
      thread = parseConversationThread(sysoutId);
    } catch {
      return {
        external_run_id: sysoutId,
        agent_thread_id: sysoutId,
        status: "failed",
      };
    }
    const snapshot = await ctx.promptSnapshot?.(thread);
    const live = snapshot && !("questions_empty" in snapshot)
      ? [...snapshot]
      : await ctx.listPrompts(thread);
    const prompts = snapshot && "questions_empty" in snapshot
      ? [...new Map([...(run.prompts ?? []).filter((prompt) => !prompt.prompt_id.startsWith("q:")), ...live]
        .map((prompt) => [prompt.prompt_id, prompt])).values()]
      : live;
    const transcript = await ctx.readTranscript(sysoutId);
    const observed = handleFromWait(waitFromAbsentee({ prompts, transcript }), {
      external_run_id: sysoutId,
      sysout_id: sysoutId,
    });
    const handle = snapshot === undefined
      ? ctx.promptSnapshot
        ? { ...observed, prompts: undefined, prompt_updates: prompts }
        : prompts.length ? observed : { ...observed, prompts: undefined }
      : { ...observed, prompts };
    restoreDshUsageBaseline(thread.target, run.id, run.checkpoint);
    const request = run.checkpoint?.prompt_request_id;
    if (typeof request === "string" && request && handle.status !== "waiting_human") {
      const close = await readTurnClose(thread.target, request).catch((error: unknown) => {
        if (error && typeof error === "object" && (error as { code?: unknown }).code === "scan_store") throw error;
        return undefined;
      });
      if (close?.status === "completed" && "summary" in close && !("truncated" in close) && close.summary !== "QUIET") {
        return withRunUsage({
          external_run_id: sysoutId, agent_thread_id: sysoutId, status: "completed",
          output_proven: true, result: { summary: close.summary, kind: "message" }, prompts: [],
          transcript: { kind: "assistant", text: close.summary },
        }, thread.target, run.id);
      }
      if (close) return withRunUsage(closedHandle(sysoutId, close), thread.target, run.id);
      return handle;
    }
    if (handle.status === "completed" || handle.status === "failed") {
      return attachUsageCheckpoint(await withRunUsage(handle, thread.target, run.id), thread.target, run);
    }
    return attachUsageCheckpoint(handle, thread.target, run);
  },
};

/** A verified end that is not a complete answer. Protocol state stays structured. */
function closedHandle(sysoutId: string, close: TurnClose): ExecutorRunHandle {
  const result = closeResult(close);
  return {
    external_run_id: sysoutId,
    agent_thread_id: sysoutId,
    status: close.status,
    request_closed: true,
    result,
    prompts: [],
    transcript: {
      kind: result.kind === "truncated" && result.summary ? "assistant" : "system",
      text: result.summary || undefined,
      turn: {
        state: "ended",
        ok: close.status === "completed",
        reason: "reason" in close ? close.reason : result.kind,
      },
    },
  } as ExecutorRunHandle;
}

function closeResult(close: TurnClose): { summary: string; kind: string; reason?: string } {
  if (close.status === "completed" && "quiet" in close) return { summary: "QUIET", kind: "quiet" };
  if (close.status === "completed" && "empty" in close) return { summary: "", kind: "empty" };
  if (close.status === "completed" && "truncated" in close) {
    return { summary: close.summary ?? "", kind: "truncated", reason: close.reason };
  }
  if (close.status === "failed" || close.status === "cancelled") {
    return { summary: close.reason, kind: "error", reason: close.reason };
  }
  return { summary: "summary" in close ? close.summary : "", kind: "message" };
}

function attachUsageCheckpoint(
  handle: ExecutorRunHandle,
  sessionId: string,
  run: WorkRun,
): ExecutorRunHandle {
  if (run.checkpoint) return handle;
  const checkpoint = dshUsageCheckpoint(sessionId, run.id);
  if (!checkpoint) return handle;
  return { ...handle, checkpoint };
}

async function withRunUsage(
  handle: ExecutorRunHandle,
  sessionId: string,
  runId: string,
): Promise<ExecutorRunHandle> {
  const usage = await takeDshRunUsage(sessionId, runId);
  if (!usage) return handle;
  return {
    ...handle,
    result: {
      summary: handle.result?.summary ?? "",
      ...handle.result,
      usage,
    },
  };
}

export function dshCanReadLocalWorkspace(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !resolveOperatorDshBaseUrl(env);
}

export function dshExecutorPrompts(handle: ExecutorRunHandle): ThreadPrompt[] {
  return handle.prompts ?? [];
}
