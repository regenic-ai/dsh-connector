import type { JsonValue, PromptAnswer, ThreadPrompt } from "@regenic/connector-contract";

/** Agent-scoped DSH waterfalls this connector answers (`dsh-api-remotes` forwarding allowlist). */
export const DSH_QUESTION_EVENT = "user-questions/request";
export const DSH_APPROVAL_EVENT = "approval/request";

/**
 * DSH replays still-pending waterfalls right after the `$events` `ready` item,
 * with no end marker. Until this window passes the replay may be incomplete.
 */
export const DSH_EVENTS_SETTLE_MS = 500;

/** Replies to one forwarded waterfall from the event stream's own Peer. */
export type DshEventResponder = (eventId: string, value: JsonValue) => Promise<void>;

const stores = new Map<string, DshPromptStore>();

export function dshPromptStoreFor(installationId: string): DshPromptStore {
  let store = stores.get(installationId);
  if (!store) {
    store = new DshPromptStore();
    stores.set(installationId, store);
  }
  return store;
}

export function dropDshPromptStore(installationId: string): void {
  stores.delete(installationId);
}

interface PendingEvent {
  sessionId: string;
  /** `wait.callId` of a timed question; the same call later turns `continued`. */
  callId?: string;
  prompt: ThreadPrompt;
}

interface ProjectedQuestions {
  userQuestions?: unknown;
  inbox?: unknown;
}

/**
 * Open DSH prompts for one installation.
 *
 * A blocking question, an open timed question, and a tool approval exist only
 * as pending Remote Event waterfalls; a timed question whose foreground wait
 * ended is `continued` in the `userQuestions` projection.
 */
export class DshPromptStore {
  private readonly events = new Map<string, PendingEvent>();
  private readonly projected = new Map<string, ProjectedQuestions>();
  private readonly continued = new Map<string, Map<string, ThreadPrompt>>();
  private responderFn: DshEventResponder | undefined;
  private replayed: Set<string> | undefined;
  private eventsLive = false;
  private controlLive = false;
  private revision = 0;

  /** Complete list while both streams are live; `undefined` while the store may be missing prompts. */
  snapshot(sessionId: string): ThreadPrompt[] | undefined {
    return this.eventsLive && this.controlLive ? this.list(sessionId) : undefined;
  }

  generation(): string {
    return String(this.revision);
  }

  list(sessionId: string): ThreadPrompt[] {
    const prompts: ThreadPrompt[] = [];
    const waiting = new Set<string>();
    for (const event of this.events.values()) {
      if (event.sessionId !== sessionId) continue;
      prompts.push(event.prompt);
      if (event.callId) waiting.add(event.callId);
    }
    for (const [callId, prompt] of this.continued.get(sessionId) ?? []) {
      if (!waiting.has(callId)) prompts.push(prompt);
    }
    return prompts;
  }

  find(sessionId: string, promptId: string): ThreadPrompt | undefined {
    return this.list(sessionId).find((prompt) => prompt.prompt_id === promptId);
  }

  responder(): DshEventResponder | undefined {
    return this.responderFn;
  }

  /** The mux socket closed: prompts stay visible, but none can be answered or proven complete. */
  disconnect(): void {
    this.responderFn = undefined;
    this.replayed = undefined;
    this.eventsLive = false;
    this.controlLive = false;
    this.revision += 1;
  }

  /** A new `$events` generation opened; its replay will re-deliver every waterfall still pending. */
  eventsReady(responder: DshEventResponder): void {
    this.responderFn = responder;
    this.replayed = new Set();
    this.eventsLive = false;
    this.revision += 1;
  }

  /** Close the replay window and drop waterfalls the new generation did not re-deliver. */
  settleEvents(): string[] {
    const replayed = this.replayed ?? new Set<string>();
    const touched = new Set<string>();
    for (const [eventId, event] of this.events) {
      if (replayed.has(eventId)) continue;
      this.events.delete(eventId);
      touched.add(event.sessionId);
    }
    this.replayed = undefined;
    this.eventsLive = true;
    this.revision += 1;
    return [...touched];
  }

  /** Record one forwarded `waterfall` item. Returns its Session id when it opened a prompt. */
  offerWaterfall(frame: Record<string, unknown>): string | undefined {
    const eventId = nonEmpty(frame.eventId);
    const sessionId = nonEmpty(frame.agentId);
    const request = isObject(frame.request) ? frame.request : undefined;
    if (!eventId || !sessionId || !request) return undefined;
    const prompt = frame.event === DSH_QUESTION_EVENT
      ? questionPrompt(questionPromptId(eventId), request.questions)
      : frame.event === DSH_APPROVAL_EVENT
        ? approvalPrompt(eventId, request)
        : undefined;
    if (!prompt) return undefined;
    const wait = isObject(request.wait) ? request.wait : undefined;
    const callId = frame.event === DSH_QUESTION_EVENT ? nonEmpty(wait?.callId) : undefined;
    this.events.set(eventId, { sessionId, ...(callId ? { callId } : {}), prompt });
    this.replayed?.add(eventId);
    this.revision += 1;
    return sessionId;
  }

  /** DSH settled a waterfall elsewhere (another Client answered, or the request was withdrawn). */
  cancelEvent(eventId: string): string | undefined {
    const event = this.events.get(eventId);
    if (!event) return undefined;
    this.events.delete(eventId);
    this.revision += 1;
    return event.sessionId;
  }

  /** `session/control` baseline: complete projection values for every Session the Host lists. */
  controlBaseline(projections: unknown): string[] {
    const touched = new Set([...this.continued.keys()]);
    this.projected.clear();
    this.continued.clear();
    if (isObject(projections)) {
      for (const [sessionId, block] of Object.entries(projections)) {
        const values = isObject(block) && isObject(block.values) ? block.values : {};
        this.projected.set(sessionId, { userQuestions: values.userQuestions, inbox: values.inbox });
        this.refreshContinued(sessionId);
        touched.add(sessionId);
      }
    }
    this.controlLive = true;
    this.revision += 1;
    return [...touched];
  }

  /** `session/control` projection frame: only listed keys changed. */
  controlChanges(sessionId: string, changes: unknown): boolean {
    if (!Array.isArray(changes)) return false;
    const current = this.projected.get(sessionId) ?? {};
    let relevant = false;
    for (const change of changes) {
      if (!isObject(change)) continue;
      if (change.key === "userQuestions") current.userQuestions = change.val;
      else if (change.key === "inbox") current.inbox = change.val;
      else continue;
      relevant = true;
    }
    if (!relevant) return false;
    this.projected.set(sessionId, current);
    this.refreshContinued(sessionId);
    this.revision += 1;
    return true;
  }

  /** Forget one prompt after its answer was accepted. */
  remove(sessionId: string, promptId: string): boolean {
    const parsed = parseDshPromptId(promptId);
    if (!parsed) return false;
    if (parsed.kind === "continued") {
      const bucket = this.continued.get(sessionId);
      if (!bucket?.delete(parsed.callId)) return false;
      if (bucket.size === 0) this.continued.delete(sessionId);
    } else {
      const event = this.events.get(parsed.eventId);
      if (event?.sessionId !== sessionId) return false;
      this.events.delete(parsed.eventId);
    }
    this.revision += 1;
    return true;
  }

  private refreshContinued(sessionId: string): void {
    const values = this.projected.get(sessionId);
    const queued = queuedReplies(values?.inbox);
    const view = isObject(values?.userQuestions) ? values.userQuestions : undefined;
    const bucket = new Map<string, ThreadPrompt>();
    for (const row of Array.isArray(view?.active) ? view.active : []) {
      if (!isObject(row) || row.state !== "continued") continue;
      const callId = nonEmpty(row.callId);
      if (!callId || queued.has(callId)) continue;
      const prompt = questionPrompt(continuedPromptId(callId), row.questions);
      if (prompt) bucket.set(callId, prompt);
    }
    if (bucket.size) this.continued.set(sessionId, bucket);
    else this.continued.delete(sessionId);
  }
}

export function questionPromptId(eventId: string): string {
  return `q:${eventId}`;
}

export function approvalPromptId(eventId: string): string {
  return `a:${eventId}`;
}

export function continuedPromptId(callId: string): string {
  return `c:${callId}`;
}

export type DshPromptRef =
  | { kind: "question"; eventId: string }
  | { kind: "approval"; eventId: string }
  | { kind: "continued"; callId: string };

export function parseDshPromptId(promptId: string): DshPromptRef | undefined {
  const id = promptId.slice(2).trim();
  if (!id || promptId[1] !== ":") return undefined;
  if (promptId[0] === "q") return { kind: "question", eventId: id };
  if (promptId[0] === "a") return { kind: "approval", eventId: id };
  if (promptId[0] === "c") return { kind: "continued", callId: id };
  return undefined;
}

/** `AskUserQuestionAnswer`: one item per question, `custom` only when typed. */
export function dshQuestionAnswer(answer: PromptAnswer): {
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
} {
  return {
    answers: answer.answers.map((item) => ({
      id: item.id,
      selected: [...item.selected],
      ...(item.custom ? { custom: item.custom } : {}),
    })),
  };
}

/** `ApprovalOutcome` for a decision taken on the approval card. */
export function dshApprovalOutcome(answer: PromptAnswer): "allowed-once" | "rejected" {
  const selected = answer.answers[0]?.selected ?? [];
  return selected.some((label) => /^allow$/i.test(label)) ? "allowed-once" : "rejected";
}

export function questionPrompt(promptId: string, items: unknown): ThreadPrompt | undefined {
  const questions = settleQuestionIdentity(Array.isArray(items)
    ? items.flatMap((item) => mapQuestion(item))
    : []);
  if (questions.length === 0) {
    return undefined;
  }
  const plan = questions.some((question) => question.presentation === "plan_review");
  const approval = questions.length === 1 && questions[0]?.presentation === "approval";
  return {
    prompt_id: promptId,
    presentation: approval ? "approval" : plan ? "plan_review" : "choice",
    title: firstText(items, "header"),
    detail: firstText(items, "detail"),
    questions: questions.map(({ presentation: _presentation, ...question }) => question),
  };
}

export function approvalPrompt(
  eventId: string,
  request: Record<string, unknown>,
): ThreadPrompt {
  const tool = nonEmpty(request.toolName) ?? "this action";
  const display = isObject(request.displayReason) ? request.displayReason : undefined;
  const reason = nonEmpty(request.reason) ?? nonEmpty(display?.en) ?? `Allow ${tool}?`;
  return {
    prompt_id: approvalPromptId(eventId),
    presentation: "approval",
    title: tool,
    detail: reason,
    questions: [
      {
        id: "decision",
        prompt: reason,
        options: [{ label: "Allow" }, { label: "Refuse" }],
      },
    ],
  };
}

/** Call ids of replies already waiting in the Session inbox; DSH refuses a second one. */
function queuedReplies(inbox: unknown): Set<string> {
  const queued = new Set<string>();
  if (!isObject(inbox)) return queued;
  for (const lane of [inbox["next-step"], inbox["next-turn"]]) {
    for (const message of Array.isArray(lane) ? lane : []) {
      const source = isObject(message) && isObject(message.source) ? message.source : undefined;
      const callId = source?.kind === "user-question-reply" ? nonEmpty(source.callId) : undefined;
      if (callId) queued.add(callId);
    }
  }
  return queued;
}

/**
 * A repeated host id is not a unique reply address.
 * Those questions stay visible and cannot be submitted. No replacement id is minted.
 */
function settleQuestionIdentity<T extends { id?: string }>(
  questions: readonly T[],
): Array<Omit<T, "id"> & { id?: string; read_only?: boolean }> {
  const counts = new Map<string, number>();
  for (const question of questions) {
    if (!question.id) continue;
    counts.set(question.id, (counts.get(question.id) ?? 0) + 1);
  }
  return questions.map((question) => {
    if (question.id && (counts.get(question.id) ?? 0) === 1) return question;
    const { id: _id, ...rest } = question;
    return { ...rest, read_only: true };
  });
}

function mapQuestion(
  value: unknown,
): Array<ThreadPrompt["questions"][number] & { presentation?: "plan_review" | "approval" }> {
  if (!isObject(value)) {
    return [];
  }
  const id = typeof value.id === "string" ? value.id.trim() : "";
  const usable = /^[\x21-\x7e]{1,128}$/.test(id);
  const prompt =
    (typeof value.question === "string" && value.question.trim()) ||
    (typeof value.header === "string" && value.header.trim()) ||
    "";
  if (!prompt) {
    return [];
  }
  const intent = isObject(value.intent) ? value.intent : undefined;
  // DSH fixes an approval or plan review to its option labels; any other question
  // takes free text and may be left unanswered, which DSH reports as skipped.
  const fixed = intent?.kind === "approval" || intent?.kind === "plan-review";
  const detail = typeof value.detail === "string" && value.detail.trim() ? value.detail.trim() : "";
  const approve =
    typeof intent?.approve === "string" && intent.approve.trim()
      ? intent.approve.trim()
      : "";
  const options = Array.isArray(value.options)
    ? value.options.flatMap((option) => {
        if (!isObject(option) || typeof option.label !== "string" || !option.label.trim()) {
          return [];
        }
        const label = option.label.trim();
        return [
          {
            label,
            ...(typeof option.description === "string" && option.description.trim()
              ? { description: option.description.trim() }
              : {}),
            ...((intent?.kind === "plan-review" || intent?.kind === "approval") && approve === label
              ? { emphasized: true as const }
              : {}),
          },
        ];
      })
    : [];
  return [
    {
      ...(usable ? { id } : { read_only: true as const }),
      prompt,
      ...(options.length > 0 ? { options } : {}),
      ...(value.multiSelect === true || value.multi_select === true
        ? { multi_select: true }
        : {}),
      ...(detail ? { detail } : {}),
      ...(fixed ? {} : { allow_custom: true as const, allow_skip: true as const }),
      ...(intent?.kind === "plan-review" ? { presentation: "plan_review" as const } : {}),
      ...(intent?.kind === "approval" ? { presentation: "approval" as const } : {}),
    },
  ];
}

function firstText(questions: unknown, field: "header" | "detail"): string | undefined {
  if (!Array.isArray(questions)) {
    return undefined;
  }
  for (const item of questions) {
    const text = isObject(item) ? nonEmpty(item[field]) : undefined;
    if (text) return text;
  }
  return undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
