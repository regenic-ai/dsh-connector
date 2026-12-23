import {
  DshApiError,
  historyEventKey,
  pageHistoryEvents,
  runHistoryEvents,
  type DshCliClient,
  type DshCliRun,
  type DshHistoryPage,
} from "./dsh-cli-client";
import type { DshRunLog } from "./dsh-run-log";

export class DshCliSessionClient {
  private readonly inflight = new Map<string, { text: string; promise: Promise<{ accepted: true; rpc_id: string }> }>();

  constructor(
    private readonly runLog: DshRunLog,
    private readonly client?: Pick<DshCliClient, "run">,
  ) {}

  async sessionHistory(input: {
    sessionId?: string;
    maxMessages?: number;
    beforeSeq?: number;
  } = {}): Promise<DshHistoryPage> {
    return this.runLog.exclusive(async () => {
      await this.publishHistory();
      return pageHistoryEvents(await this.runLog.listEvents(), input);
    });
  }

  async sessionPrompt(input: {
    sessionId?: string;
    text?: string;
    content?: Array<{
      type: string;
      text?: string;
      name?: string;
      filename?: string;
      path?: string;
    }>;
    requestId?: string;
  }): Promise<{
    accepted: true;
    rpc_id: string;
  }> {
    if (!this.client) {
      throw new DshApiError("DSH CLI client is not configured for send", "internal");
    }
    const text = flattenPromptText(input).trim();
    if (text.length === 0) {
      throw new DshApiError("Send intent must include a text body or attachment");
    }
    const requestId = suppliedPromptRequestId(input.requestId);
    if (requestId) {
      const pending = this.inflight.get(requestId);
      if (pending) {
        if (pending.text !== text) {
          throw new DshApiError("DSH requestId was already used with different content", "bad-request");
        }
        return pending.promise;
      }
      const promise = this.runLog.exclusive(async () => {
        await this.settleOpenRuns(requestId);
        return this.replayOrSubmit(requestId, text);
      });
      this.inflight.set(requestId, { text, promise });
      try {
        return await promise;
      } finally {
        this.inflight.delete(requestId);
      }
    }
    return this.runLog.exclusive(async () => {
      await this.settleOpenRuns();
      return this.submit(text);
    });
  }

  private async settleOpenRuns(exceptRequestId?: string): Promise<void> {
    for (const run of await this.runLog.list()) {
      const status = run.status ?? "completed";
      const requestId = run.request_id ?? run.run_id;
      if (status === "claimed" && requestId !== exceptRequestId) {
        await this.execute(run, run.request_id);
      } else if (status === "running") {
        await this.runLog.append({ ...run, status: "uncertain" });
      }
    }
    await this.publishHistory();
  }

  private async publishHistory(): Promise<void> {
    const published = await this.runLog.listEvents();
    const seen = new Set(published.map((event) => historyEventKey(event)));
    let nextSeq = published.reduce((max, event) => Math.max(max, event.seq), -1) + 1;
    const pending = [];
    for (const run of await this.runLog.list()) {
      for (const event of runHistoryEvents(run)) {
        const key = historyEventKey(event);
        if (seen.has(key)) continue;
        pending.push({ ...event, seq: nextSeq++ });
        seen.add(key);
      }
    }
    if (pending.length > 0) await this.runLog.appendEvents(pending);
  }

  private async replayOrSubmit(
    requestId: string,
    text: string,
  ): Promise<{ accepted: true; rpc_id: string }> {
    const existing = (await this.runLog.list()).find(
      (run) => (run.request_id ?? run.run_id) === requestId,
    );
    if (existing) {
      if (existing.task !== text) {
        throw new DshApiError("DSH requestId was already used with different content", "bad-request");
      }
      const status = existing.status ?? "completed";
      if (status === "completed") {
        return { accepted: true, rpc_id: requestId };
      }
      if (status === "claimed") {
        return this.execute(existing, requestId);
      }
      if (status === "running") {
        await this.runLog.append({ ...existing, status: "uncertain" });
      }
      if (status === "failed") {
        throw new DshApiError("DSH CLI request failed", "internal");
      }
      throw new DshApiError("DSH CLI request result is unknown", "internal");
    }
    return this.submit(text, requestId);
  }

  private async submit(
    text: string,
    requestId?: string,
  ): Promise<{ accepted: true; rpc_id: string }> {
    const nextSeq = (await this.runLog.list()).reduce(
      (max, run) => Math.max(max, run.seq),
      -1,
    ) + 1;
    const identity = requestId ?? `cli-${nextSeq}`;
    const claimed: DshCliRun = {
      run_id: identity,
      seq: nextSeq,
      task: text,
      stdout: "",
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      status: "claimed",
      request_id: identity,
    };
    await this.runLog.append(claimed);
    await this.publishHistory();
    return this.execute(claimed, identity);
  }

  private async execute(
    claimed: DshCliRun,
    requestId?: string,
  ): Promise<{ accepted: true; rpc_id: string }> {
    const identity = requestId ?? claimed.request_id ?? claimed.run_id;
    await this.runLog.append({ ...claimed, run_id: identity, request_id: identity, status: "running" });
    let run: DshCliRun;
    try {
      run = await this.client!.run(claimed.task, claimed.seq);
    } catch (error) {
      await this.runLog.append({
        ...claimed,
        run_id: identity,
        request_id: identity,
        status: "failed",
        finished_at: new Date().toISOString(),
      });
      await this.publishHistory().catch(() => undefined);
      throw error;
    }
    await this.runLog.append({
      ...claimed,
      stdout: run.stdout,
      started_at: run.started_at,
      finished_at: run.finished_at,
      run_id: identity,
      request_id: identity,
      native_run_id: run.run_id,
      status: "completed",
    });
    // Delivery can be retried from history. A completed CLI result stays completed.
    await this.publishHistory().catch(() => undefined);
    return { accepted: true, rpc_id: identity };
  }
}

function suppliedPromptRequestId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const id = value.trim();
  if (!/^[\x21-\x7e]{1,128}$/.test(id)) {
    throw new DshApiError("DSH requestId must be 1-128 visible ASCII characters", "bad-request");
  }
  return id;
}

function flattenPromptText(input: {
  text?: string;
  content?: Array<{
    type: string;
    text?: string;
    name?: string;
    filename?: string;
    path?: string;
  }>;
}): string {
  if (typeof input.text === "string" && input.text.trim().length > 0) {
    return input.text;
  }
  return (input.content ?? [])
    .flatMap((part) => {
      if (part.type === "text" && typeof part.text === "string") {
        return [part.text];
      }
      if (part.name) {
        return [`[Attached: ${part.name}]`];
      }
      if (part.filename) {
        return [`[Attached: ${part.filename}]`];
      }
      if (part.path) {
        return [`[Attached: ${part.path}]`];
      }
      return [];
    })
    .join("\n\n");
}
