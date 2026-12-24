import { createHash } from "node:crypto";
import {
  INGEST_SCHEMA_VERSION,
  channelRecord,
  type ConnectorCursor,
  type ContentPart,
  type IngestBatch,
  type IngestRecord,
  type JsonValue,
  type MessageDirection,
  type MessageKind,
  type MessagePurpose,
  type MessageTurn,
  type PollResult,
  type SyncPollHint,
  type ThreadActivity,
} from "@regenic/connector-contract";
import { DshApiError, type DshHistoryEvent, type DshHistoryPage } from "./dsh-cli-client";
import type { DshSessionLiveHub } from "./dsh-session-live";

export const DSH_SOURCE = "dsh";
export const DSH_MAX_HISTORY_PAGES = 100;

export interface DshSurfaceEvent {
  type: "user/message" | "assistant/message";
  record_type: "message" | "thread_status" | "activity";
  purpose: MessagePurpose;
  native_type?: string;
  kind: MessageKind;
  direction: MessageDirection;
  seq: number;
  time: number;
  actor_id: string;
  activity?: ThreadActivity;
  turn?: MessageTurn;
  request_id?: string;
  question_ids?: string[];
  attrs?: Record<string, JsonValue>;
  /** Full source object when it does not fit in the bounded payload. */
  content?: ContentPart[];
  data: { content: Array<{ type: "text"; text: string }> };
}

export interface DshHistoryQuery {
  maxMessages?: number;
  beforeSeq?: number;
}

export interface DshSessionPollConnectorOptions {
  connector_id: string;
  org_id: string;
  session_id: string;
  page_size?: number;
  max_history_pages?: number;
  now?: () => string;
  live?: DshSessionLiveHub;
}

export interface DshSessionHistoryClient {
  sessionHistory(input: {
    sessionId: string;
    maxMessages?: number;
    beforeSeq?: number;
  }): Promise<DshHistoryPage>;
}

export class DshSessionPollConnector {
  readonly source = DSH_SOURCE;
  lastSurfacePage: { events: DshSurfaceEvent[]; hasMore: boolean } = {
    events: [],
    hasMore: false,
  };
  private readonly pageSize: number;
  private readonly maxHistoryPages: number;
  private readonly now: () => string;

  constructor(
    private readonly client: DshSessionHistoryClient,
    private readonly options: DshSessionPollConnectorOptions,
  ) {
    this.pageSize = options.page_size ?? 20;
    if (!Number.isInteger(this.pageSize) || this.pageSize < 1 || this.pageSize > 100) {
      throw new Error("DSH page_size must be an integer from 1 through 100");
    }
    this.maxHistoryPages = options.max_history_pages ?? DSH_MAX_HISTORY_PAGES;
    if (!Number.isInteger(this.maxHistoryPages) || this.maxHistoryPages < 1) {
      throw new Error("DSH max_history_pages must be a positive integer");
    }
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async historyPage(query: DshHistoryQuery = {}): Promise<{
    events: DshSurfaceEvent[];
    hasMore: boolean;
  }> {
    const maxMessages = query.maxMessages ?? this.pageSize;
    assertPageLimit("maxMessages", maxMessages);
    if (query.beforeSeq !== undefined) {
      assertSeq("beforeSeq", query.beforeSeq);
    }
    const page = await this.client.sessionHistory({
      sessionId: this.options.session_id,
      maxMessages,
      beforeSeq: query.beforeSeq,
    });
    return {
      events: toSurfaceEvents(page.events),
      hasMore: page.hasMore,
    };
  }

  async poll(cursor: ConnectorCursor | null): Promise<PollResult> {
    const live = await this.pollLive(cursor);
    if (live) {
      return live;
    }
    const { afterSeq, resumeBefore } = parseCursor(cursor);
    const collected = await this.collectHistoryAfter(afterSeq, resumeBefore);
    if (!collected.reached) {
      const nextCursor = formatResumeCursor(afterSeq, collected.resumeBefore);
      this.lastSurfacePage = { events: [], hasMore: true };
      return {
        ...this.toPollResult(cursor?.value, nextCursor, []),
        has_more: true,
        poll_hint: dshPollHint(nextCursor, true),
      };
    }
    const surface = toSurfaceEvents(collected.events).filter((event) => event.seq > afterSeq);
    const window = surface.slice(0, this.pageSize);
    // Prefer surface progress; if everything was invisible, still advance past
    // the raw history we walked so tip polls do not restart from seq -1.
    const collectedSeqs = collected.events
      .map((event) => event.seq)
      .filter((seq) => Number.isInteger(seq));
    const maxCollected =
      collectedSeqs.length > 0 ? Math.max(...collectedSeqs) : undefined;
    const nextCursor = window.length > 0
      ? String(window[window.length - 1].seq)
      : maxCollected !== undefined
        ? String(maxCollected)
        : afterSeq >= 0
          ? String(afterSeq)
          : "-1";
    this.lastSurfacePage = {
      events: window,
      hasMore: surface.length > window.length,
    };
    return {
      ...this.toPollResult(cursor?.value, nextCursor, window),
      poll_hint: dshPollHint(nextCursor, surface.length > window.length),
    };
  }

  private async collectHistoryAfter(
    afterSeq: number,
    resumeBefore: number | undefined,
  ): Promise<
    | { reached: true; events: DshHistoryEvent[] }
    | { reached: false; resumeBefore: number }
  > {
    const collected: DshHistoryEvent[] = [];
    let beforeSeq = resumeBefore;
    // One source page. The resume cursor carries the rest; Regenic asks again.
    const pageBudget = Math.min(1, this.maxHistoryPages);
    for (let hop = 0; hop < pageBudget; hop += 1) {
      const page = await this.client.sessionHistory({
        sessionId: this.options.session_id,
        maxMessages: this.pageSize,
        beforeSeq,
      });
      collected.push(...page.events);
      const seqs = page.events
        .map((event) => event.seq)
        .filter((seq) => Number.isInteger(seq));
      const minSeq = seqs.length > 0 ? Math.min(...seqs) : undefined;
      if (page.events.length === 0 || page.hasMore !== true) {
        return { reached: true, events: dedupeHistoryEvents(collected) };
      }
      if (minSeq !== undefined && minSeq <= afterSeq + 1) {
        return { reached: true, events: dedupeHistoryEvents(collected) };
      }
      if (minSeq === undefined) {
        throw new DshApiError("DSH history page has no valid seq", "internal");
      }
      if (beforeSeq !== undefined && minSeq >= beforeSeq) {
        throw new DshApiError("DSH history page did not move beforeSeq", "internal");
      }
      beforeSeq = minSeq;
    }
    if (beforeSeq === undefined) {
      throw new DshApiError("DSH history page has no valid seq", "internal");
    }
    return { reached: false, resumeBefore: beforeSeq };
  }

  private async pollLive(cursor: ConnectorCursor | null): Promise<PollResult | undefined> {
    const events = this.options.live?.drain(this.options.session_id) ?? [];
    if (events.length === 0) {
      return undefined;
    }
    const { afterSeq } = parseCursor(cursor);
    const surface = toSurfaceEvents(events).filter((event) => event.seq > afterSeq);
    if (surface.length === 0) {
      return undefined;
    }
    this.lastSurfacePage = { events: surface, hasMore: false };
    const keepCursor = cursor?.value;
    return {
      ...this.toPollResult(keepCursor, keepCursor, surface, true),
      poll_hint: dshPollHint(keepCursor, false),
    };
  }

  private toPollResult(
    cursor: string | undefined,
    nextCursor: string | undefined,
    window: DshSurfaceEvent[],
    live = false,
  ): PollResult {
    const batch: IngestBatch = {
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: this.options.connector_id,
      org_id: this.options.org_id,
      delivery_id: live
        ? this.liveDeliveryId(window)
        : this.deliveryId(cursor, nextCursor),
      received_at: this.now(),
      next_cursor: nextCursor,
      records: window.map((event) => this.toRecord(event)),
    };
    return { batch, next_cursor: nextCursor };
  }

  private toRecord(event: DshSurfaceEvent): IngestRecord {
    return channelRecord({
      channel: this.source,
      kind: event.kind,
      direction: event.direction,
      external_id: `${this.options.session_id}:${event.seq}`,
      occurred_at: new Date(event.time).toISOString(),
      actor_id: event.actor_id,
      activity: event.activity,
      turn: event.turn,
      request_id: event.request_id,
      question_ids: event.question_ids,
      native_type: event.native_type,
      purpose: event.purpose,
      attrs: event.attrs,
      ...(event.content ? { content: event.content } : {}),
      scope_id: this.options.session_id,
      type: event.record_type,
      text: event.data.content.map((part) => part.text).join(""),
    });
  }

  private deliveryId(
    cursor: string | undefined,
    nextCursor: string | undefined,
  ): string {
    const pageIdentity = [
      this.options.session_id,
      cursor ?? "initial",
      nextCursor ?? "complete",
    ].join("\u0000");
    const hash = createHash("sha256").update(pageIdentity).digest("hex");
    return `dsh-history:${this.options.session_id}:${hash}`;
  }

  private liveDeliveryId(window: DshSurfaceEvent[]): string {
    const identity = window.map((event) => String(event.seq)).join(",");
    const hash = createHash("sha256").update(identity).digest("hex").slice(0, 16);
    return `dsh-live:${this.options.session_id}:${hash}`;
  }
}

function toSurfaceEvents(events: DshHistoryEvent[]): DshSurfaceEvent[] {
  const surface = events
    .flatMap((event) => toSurfaceEvent(event))
    .sort((left, right) => left.seq - right.seq);
  return appendWorkingMarker(events, surface);
}

function dedupeHistoryEvents(events: DshHistoryEvent[]): DshHistoryEvent[] {
  const seen = new Set<number>();
  const unique: DshHistoryEvent[] = [];
  for (const event of events) {
    if (!Number.isInteger(event.seq) || seen.has(event.seq)) {
      continue;
    }
    seen.add(event.seq);
    unique.push(event);
  }
  return unique;
}

function assertPageLimit(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new DshApiError(`${name} must be an integer from 1 through 100`, "bad-request");
  }
}

function assertSeq(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new DshApiError(`${name} must be a non-negative integer`, "bad-request");
  }
}

export function toSurfaceEvent(event: DshHistoryEvent): DshSurfaceEvent[] {
  const classified = classifyDshHistoryEvent(event);
  if (!classified) {
    return [];
  }
  if (!Number.isInteger(event.seq) || event.seq < 0 || !Number.isFinite(event.time)) {
    throw new DshApiError(`DSH event seq or time is invalid: ${event.seq}`);
  }
  const retained = retainedSource(event);
  return [
    {
      type: classified.type,
      record_type: classified.record_type,
      purpose: classified.purpose,
      native_type: classified.native_type,
      kind: classified.kind,
      direction: classified.direction,
      seq: event.seq,
      time: event.time,
      actor_id: classified.actor_id,
      activity: classified.activity,
      turn: classified.turn,
      request_id: classified.request_id,
      ...(classified.question_ids ? { question_ids: classified.question_ids } : {}),
      attrs: classified.attrs ?? retained.attrs,
      ...(retained.content ? { content: retained.content } : {}),
      data: { content: [{ type: "text", text: classified.text }] },
    },
  ];
}

/**
 * Keep every source event the host already delivered.
 * Chat text stays a message. Turn boundaries stay thread status.
 * Tools, questions, and types this connector does not interpret stay
 * activity, with the native type. A short payload stays on the record.
 * A larger source object stays intact as an attachment. None of these
 * marks prove a final output.
 */
export function classifyDshHistoryEvent(event: DshHistoryEvent): {
  type: "user/message" | "assistant/message";
  record_type: "message" | "thread_status" | "activity";
  purpose: MessagePurpose;
  native_type: string;
  kind: MessageKind;
  direction: MessageDirection;
  actor_id: string;
  text: string;
  activity?: ThreadActivity;
  turn?: MessageTurn;
  request_id?: string;
  question_ids?: string[];
  attrs?: Record<string, JsonValue>;
} {
  if (event.type === "user/message") {
    const text = extractTextBlocks(userMessageFromData(event.data));
    const sourceKind = sourceKindFrom(event.data);
    const requestId = sourceRequestId(event.data);
    if (!text) {
      return {
        ...sourceFact(event, "unknown", "user/message"),
        actor_id: sourceKind || "user",
        ...(requestId ? { request_id: requestId } : {}),
      };
    }
    if (isDshInternalPrompt(text)) {
      return {
        ...sourceFact(event, "unknown", "dsh/internal-prompt"),
        actor_id: sourceKind || "user",
        ...(requestId ? { request_id: requestId } : {}),
      };
    }
    if (sourceKind && sourceKind !== "user") {
      return {
        type: "user/message",
        record_type: "message",
        purpose: "message",
        native_type: event.type,
        kind: "system",
        direction: "inbound",
        actor_id: sourceKind,
        text,
        ...(requestId ? { request_id: requestId } : {}),
      };
    }
    return {
      type: "user/message",
      record_type: "message",
      purpose: "message",
      native_type: event.type,
      kind: "user",
      direction: "outbound",
      actor_id: sourceKind || "user",
      text,
      ...(requestId ? { request_id: requestId } : {}),
    };
  }
  if (event.type === "assistant/message") {
    const text = extractTextBlocks(assistantMessageFromData(event.data));
    if (!text) {
      return sourceFact(event, "unknown", "assistant/message");
    }
    if (isDshInternalPrompt(text)) {
      return sourceFact(event, "unknown", "dsh/internal-prompt");
    }
    const index = turnNumber(event.data);
    const requestId = sourceRequestId(event.data);
    return {
      type: "assistant/message",
      record_type: "message",
      purpose: "message",
      native_type: event.type,
      kind: "assistant",
      direction: "inbound",
      actor_id: "assistant",
      text,
      // The turn number names the line. Only turn/end closes the turn.
      ...(index !== undefined ? { turn: { index } } : {}),
      // Only an id the host already put on this line. Absence stays unassociated.
      ...(requestId ? { request_id: requestId } : {}),
    };
  }
  if (event.type === "turn/start") {
    return {
      type: "assistant/message",
      record_type: "thread_status",
      purpose: "status",
      native_type: event.type,
      kind: "system",
      direction: "inbound",
      actor_id: "assistant",
      text: "Still working.",
      activity: "working",
      turn: nativeTurn("open", event.data),
      ...provenRequest(event.data),
      attrs: sourceAttrs(event),
    };
  }
  if (event.type === "turn/end") {
    const reason = turnEndReasonKind(event.data);
    return {
      type: "assistant/message",
      record_type: "thread_status",
      purpose: "status",
      native_type: event.type,
      kind: "system",
      direction: "inbound",
      actor_id: "assistant",
      text: "",
      turn: {
        ...nativeTurn("ended", event.data),
        ok: reason === "completed" || reason === "max-tokens",
        ...(reason ? { reason } : {}),
      },
      ...provenRequest(event.data),
      attrs: sourceAttrs(event),
    };
  }
  if (event.type === "tool/call") {
    const text = askUserQuestionText(event.data);
    if (text) {
      const questionIds = askUserQuestionIds(event.data);
      const requestId = sourceRequestId(event.data);
      return {
        type: "assistant/message",
        record_type: "message",
        purpose: "question",
        native_type: event.type,
        kind: "assistant",
        direction: "inbound",
        actor_id: "assistant",
        activity: "awaiting_user",
        text,
        ...(questionIds ? { question_ids: questionIds } : {}),
        ...(requestId ? { request_id: requestId } : {}),
        attrs: sourceAttrs(event),
      };
    }
    return sourceFact(event, "tool", toolLabel(event.data));
  }
  return sourceFact(event, "unknown", nativeLabel(event.type));
}

function sourceFact(
  event: DshHistoryEvent,
  purpose: MessagePurpose,
  text: string,
): {
  type: "assistant/message";
  record_type: "activity";
  purpose: MessagePurpose;
  native_type: string;
  kind: "system";
  direction: "inbound";
  actor_id: string;
  text: string;
  request_id?: string;
  attrs?: Record<string, JsonValue>;
} {
  return {
    type: "assistant/message",
    record_type: "activity",
    purpose,
    native_type: nativeLabel(event.type),
    kind: "system",
    direction: "inbound",
    actor_id: "assistant",
    text,
    // The parent request, only when this event itself carries one.
    // A tool's own id is not that request.
    ...provenRequest(event.data),
    attrs: sourceAttrs(event),
  };
}

function provenRequest(data: unknown): { request_id: string } | undefined {
  const requestId = sourceRequestId(data);
  return requestId ? { request_id: requestId } : undefined;
}

function toolLabel(data: unknown): string {
  if (isObject(data) && typeof data.name === "string" && data.name.trim().length > 0) {
    return nativeLabel(data.name.trim());
  }
  return "tool/call";
}

function nativeLabel(value: string): string {
  const trimmed = value.trim();
  if (!/^[\x21-\x7e]{1,128}$/.test(trimmed)) {
    return "unknown";
  }
  return trimmed;
}

const SOURCE_PAYLOAD_LIMIT = 8192;
const SOURCE_ATTACHMENT = "source.json";

function sourceAttrs(event: DshHistoryEvent): Record<string, JsonValue> | undefined {
  return retainedSource(event).attrs;
}

/**
 * A payload that fits stays on the record. A larger one keeps a short preview
 * and the complete JSON as an attachment. Data that cannot be serialized stays
 * an explicit gap, with nothing invented in its place.
 */
function retainedSource(event: DshHistoryEvent): {
  attrs?: Record<string, JsonValue>;
  content?: ContentPart[];
} {
  if (event.data === undefined) return {};
  let encoded: string;
  try {
    encoded = JSON.stringify(event.data);
  } catch {
    return { attrs: { payload: { retained: false, reason: "unserializable" } } };
  }
  if (!encoded) return {};
  if (encoded.length <= SOURCE_PAYLOAD_LIMIT) {
    return { attrs: { payload: JSON.parse(encoded) as JsonValue } };
  }
  return {
    attrs: {
      payload: {
        retained: false,
        reason: "truncated",
        bytes: encoded.length,
        preview: encoded.slice(0, 1024),
        content_part: SOURCE_ATTACHMENT,
      },
    },
    content: [{
      role: "attachment",
      media_type: "application/json",
      source_filename: SOURCE_ATTACHMENT,
      bytes: Buffer.from(encoded, "utf8"),
    }],
  };
}

function appendWorkingMarker(
  raw: DshHistoryEvent[],
  surface: DshSurfaceEvent[],
): DshSurfaceEvent[] {
  if (raw.length === 0) {
    return surface;
  }
  const latest = raw.reduce((left, right) => (left.seq > right.seq ? left : right));
  const latestVisible = surface[surface.length - 1];
  const boundary = lastTurnBoundary(raw);
  if (boundary?.type === "turn/end") {
    return surface;
  }
  if (boundary?.type === "turn/start") {
    if (!latestVisible) {
      return surface;
    }
    // The latest host event is already ingested. Do not mint a second
    // status row on its seq.
    if (latestVisible.seq >= latest.seq) {
      return surface;
    }
    if (
      (latestVisible.activity === "working" || latestVisible.turn?.state === "open") &&
      latestVisible.seq >= latest.seq
    ) {
      return surface;
    }
    return [...surface, workingMarker(latest)];
  }
  if (!latestVisible) {
    return surface;
  }
  if (latestVisible.seq >= latest.seq) {
    return surface;
  }
  if (latestVisible.kind === "assistant" || latestVisible.activity === "awaiting_user") {
    return surface;
  }
  return [...surface, workingMarker(latest)];
}

function lastTurnBoundary(raw: DshHistoryEvent[]): DshHistoryEvent | undefined {
  let found: DshHistoryEvent | undefined;
  for (const event of raw) {
    if (event.type !== "turn/start" && event.type !== "turn/end") {
      continue;
    }
    if (!found || event.seq > found.seq) {
      found = event;
    }
  }
  return found;
}

function workingMarker(latest: DshHistoryEvent): DshSurfaceEvent {
  return {
    type: "assistant/message",
    record_type: "thread_status",
    purpose: "status",
    kind: "system",
    direction: "inbound",
    seq: latest.seq,
    time: latest.time,
    actor_id: "assistant",
    activity: "working",
    turn: { state: "open", synthetic: true },
    data: { content: [{ type: "text", text: "Still working." }] },
  };
}

function nativeTurn(state: "open" | "ended", data: unknown): MessageTurn {
  const index = turnNumber(data);
  return {
    state,
    ...(index !== undefined ? { index } : {}),
  };
}

function turnNumber(data: unknown): number | undefined {
  if (!isObject(data) || typeof data.turn !== "number") return undefined;
  if (!Number.isInteger(data.turn) || data.turn < 0 || data.turn > 1_000_000_000) return undefined;
  return data.turn;
}

function sourceRequestId(data: unknown): string | undefined {
  if (!isObject(data) || !isObject(data.source) || typeof data.source.rpcId !== "string") {
    return undefined;
  }
  return /^[\x21-\x7e]{1,128}$/.test(data.source.rpcId) ? data.source.rpcId : undefined;
}

function turnEndReasonKind(data: unknown): string | undefined {
  if (!isObject(data)) {
    return undefined;
  }
  if (isObject(data.reason) && typeof data.reason.kind === "string") {
    return data.reason.kind;
  }
  return typeof data.kind === "string" ? data.kind : undefined;
}

function parseCursor(cursor: ConnectorCursor | null): {
  afterSeq: number;
  resumeBefore?: number;
} {
  if (!cursor?.value) {
    return { afterSeq: -1 };
  }
  const exact = /^(-1|\d+)$/.exec(cursor.value);
  if (exact) {
    return { afterSeq: Number(exact[1]) };
  }
  const resume = /^(-1|\d+):(\d+)$/.exec(cursor.value);
  if (resume) {
    return { afterSeq: Number(resume[1]), resumeBefore: Number(resume[2]) };
  }
  throw new DshApiError(`DSH cursor is invalid: ${cursor.value}`);
}

function formatResumeCursor(afterSeq: number, resumeBefore: number): string {
  return `${afterSeq}:${resumeBefore}`;
}

export function dshPollHint(
  nextCursor: string | undefined,
  hasMore: boolean,
): SyncPollHint {
  if (!nextCursor) {
    return { live_seeded: false, history_pending: false };
  }
  if (/^(-1|\d+):(\d+)$/.test(nextCursor)) {
    return { live_seeded: false, history_pending: true };
  }
  return {
    live_seeded: true,
    history_pending: hasMore,
  };
}

function userMessageFromData(data: unknown): unknown {
  return data;
}

function assistantMessageFromData(data: unknown): unknown {
  return isObject(data) ? data.message : undefined;
}

function askUserQuestionIds(data: unknown): string[] | undefined {
  const questions = askUserQuestions(data);
  if (!questions) return undefined;
  const ids: string[] = [];
  for (const question of questions) {
    if (!isObject(question) || typeof question.id !== "string") continue;
    const id = question.id.trim();
    if (!/^[\x21-\x7e]{1,128}$/.test(id) || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids.length > 0 ? ids : undefined;
}

function askUserQuestions(data: unknown): unknown[] | undefined {
  if (!isObject(data) || data.name !== "ask_user_question") return undefined;
  let parsed: unknown = data.arguments;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  if (!isObject(parsed) || !Array.isArray(parsed.questions)) return undefined;
  return parsed.questions;
}

function askUserQuestionText(data: unknown): string | undefined {
  if (!isObject(data) || data.name !== "ask_user_question") {
    return undefined;
  }
  let parsed: unknown = data.arguments;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  if (!isObject(parsed) || !Array.isArray(parsed.questions)) {
    return undefined;
  }
  const blocks = parsed.questions.flatMap((question) => formatAskUserQuestion(question));
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

function formatAskUserQuestion(question: unknown): string[] {
  if (!isObject(question)) {
    return [];
  }
  const prompt =
    (typeof question.question === "string" ? question.question.trim() : "")
    || (typeof question.header === "string" ? question.header.trim() : "");
  if (!prompt) {
    return [];
  }
  const options = Array.isArray(question.options) ? question.options : [];
  const lines = options.flatMap((option) => {
    if (!isObject(option) || typeof option.label !== "string" || option.label.trim().length === 0) {
      return [];
    }
    const description =
      typeof option.description === "string" && option.description.trim().length > 0
        ? ` — ${option.description.trim()}`
        : "";
    return [`- ${option.label.trim()}${description}`];
  });
  return [lines.length > 0 ? `${prompt}\n${lines.join("\n")}` : prompt];
}

function isDshInternalPrompt(text: string): boolean {
  return /<system-reminder>|<available_skills>|Current DeepSeek Harness implementation checkout:|Time sampled while preparing turn |^background job bash-/i.test(text);
}

function extractTextBlocks(message: unknown): string | undefined {
  if (!isObject(message) || !Array.isArray(message.content)) {
    return undefined;
  }
  const text = message.content
    .flatMap((block) =>
      isObject(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("");
  return text.trim().length > 0 ? text : undefined;
}

function sourceKindFrom(data: unknown): string | undefined {
  if (
    isObject(data) &&
    isObject(data.source) &&
    typeof data.source.kind === "string" &&
    data.source.kind.trim().length > 0
  ) {
    return data.source.kind.trim();
  }
  return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
