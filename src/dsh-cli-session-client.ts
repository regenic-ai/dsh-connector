import { DshApiError, type DshCliClient, type DshHistoryPage, runsToHistoryPage } from "./dsh-cli-client";
import type { DshRunLog } from "./dsh-run-log";

export class DshCliSessionClient {
  private readonly inflight = new Map<string, Promise<{ accepted: true; rpc_id: string }>>();

  constructor(
    private readonly runLog: DshRunLog,
    private readonly client?: Pick<DshCliClient, "run">,
  ) {}

  async sessionHistory(input: {
    sessionId?: string;
    maxMessages?: number;
    beforeSeq?: number;
  } = {}): Promise<DshHistoryPage> {
    return runsToHistoryPage(await this.runLog.list(), input);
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
      if (pending) return pending;
      const replay = this.replayOrSubmit(requestId, text);
      this.inflight.set(requestId, replay);
      try {
        return await replay;
      } finally {
        this.inflight.delete(requestId);
      }
    }
    return this.submit(text);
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
      return { accepted: true, rpc_id: requestId };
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
    const run = await this.client!.run(text, nextSeq);
    await this.runLog.append(requestId ? { ...run, request_id: requestId } : run);
    return { accepted: true, rpc_id: requestId ?? run.run_id };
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
