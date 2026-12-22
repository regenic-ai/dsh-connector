import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { DshHistoryEvent, DshHistoryPage } from "./dsh-cli-client";
import { classifyDshHistoryEvent } from "./dsh-session-poll-connector";

type Reader = (beforeSeq?: number) => Promise<DshHistoryPage>;
const readers = new Map<string, Set<Reader>>();
const PAGE_BUDGET = 16;
const SCAN_FORMAT = 2;
const SCAN_ALGORITHM = 4;

interface SessionLog {
  events: Map<number, DshHistoryEvent>;
  /** Highest seq observed. A later page may still be missing below it. */
  high: number;
  /** Highest seq of the gap-free prefix. Shared scans may anchor only on this. */
  covered: number;
  reachedStart: boolean;
}

type Verdict = "reading" | "confirmed" | "conflict" | "closed";

/** A turn that ended for one request. Only a completed body may be delivered. */
export type TurnClose =
  | { status: "completed"; summary: string }
  | { status: "completed"; quiet: true }
  | { status: "completed"; empty: true }
  | { status: "completed"; truncated: true; reason: "max-tokens"; summary?: string }
  | { status: "failed"; reason: string }
  | { status: "cancelled"; reason: string };

interface RequestScan {
  verdict: Verdict;
  upper: number;
  /** Highest seq already indexed when this upper bound started. */
  anchor: number;
  /** Next page starts before this seq. It is the oldest seq of the page just read. */
  cursor?: number;
  summary?: string;
  close?: TurnClose;
}

const logs = new Map<string, SessionLog>();
const scans = new Map<string, RequestScan>();
let scanFile: string | undefined;
let loaded = false;
let failWrites = 0;
let chain: Promise<void> = Promise.resolve();
/** False until the loaded file was written by this format and algorithm. */
let cacheCurrent = true;

/** The next persisted writes fail. The previous file is left in place. */
export function failTurnScanWrites(count: number) {
  failWrites = count;
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.then(() => undefined, () => undefined);
  return run;
}

export function bindTurnHistory(id: string, read: Reader) {
  const set = readers.get(id) ?? new Set<Reader>();
  set.add(read);
  readers.set(id, set);
  return () => {
    set.delete(read);
    if (!set.size) readers.delete(id);
  };
}

/** Cursor file for the next poll and the next process. Passing undefined keeps memory only. */
export function bindTurnScanFile(path: string | undefined) {
  scanFile = path;
  loaded = false;
  logs.clear();
  scans.clear();
}

/** Drop the in-memory cursor so the next read reloads the file. */
export function clearTurnScanMemory() {
  loaded = false;
  logs.clear();
  scans.clear();
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function carriedRequest(data: unknown): string | undefined {
  const id = record(record(data).source).rpcId;
  return typeof id === "string" && /^[\x21-\x7e]{1,128}$/.test(id) ? id : undefined;
}

/**
 * One request id for lookup, turn ownership, and conflict.
 * Runtime context is not a request. A user message with a request id counts
 * even when its kind is user-rpc, retry-rpc, or missing.
 */
function requestIdOf(event: DshHistoryEvent): string | undefined {
  if (event.type !== "user/message") return undefined;
  if (record(record(event.data).source).kind === "runtime-context") return undefined;
  return carriedRequest(event.data);
}

function sessionLog(id: string): SessionLog {
  let log = logs.get(id);
  if (!log) {
    log = { events: new Map(), high: -1, covered: -1, reachedStart: false };
    logs.set(id, log);
  }
  return log;
}

function scanKey(id: string, request: string) {
  return `${id}\u0000${request}`;
}

/** The prefix is verified only when every seq from the oldest event through it is present. */
function contiguousCovered(events: Map<number, DshHistoryEvent>, reachedStart: boolean): number {
  if (!reachedStart) return -1;
  const seqs = [...events.keys()].sort((a, b) => a - b);
  if (!seqs.length) return -1;
  let covered = seqs[0];
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i] !== covered + 1) break;
    covered = seqs[i];
  }
  return covered;
}

function advanceCovered(log: SessionLog) {
  log.covered = contiguousCovered(log.events, log.reachedStart);
}

/** Every seq from the oldest stored event through `upper` is present, and history has a start. */
function coveredThrough(log: SessionLog, upper: number): boolean {
  if (!log.reachedStart) return false;
  const seqs = [...log.events.keys()].filter(seq => seq <= upper).sort((a, b) => a - b);
  if (!seqs.length || seqs[seqs.length - 1] !== upper) return false;
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i] !== seqs[i - 1] + 1) return false;
  }
  return true;
}

/** `beforeSeq` that can bring back the earliest missing seq at or above `floor`. */
function gapCursor(log: SessionLog, upper: number, floor: number): number | undefined {
  for (let seq = floor; seq <= upper; seq++) {
    if (!log.events.has(seq)) return seq + 1;
  }
  return undefined;
}

interface OwnedTurn {
  reason: string;
  message?: DshHistoryEvent;
  ended: boolean;
}

// Read the native ordered log, not the channel projection which folds outbound echoes.
// Refuse partial turns, merged requests and non-final tool steps.
function ownedTurn(events: DshHistoryEvent[], request: string): OwnedTurn | undefined {
  const users = events.filter(event => requestIdOf(event) === request);
  if (users.length !== 1) return;
  const index = events.indexOf(users[0]);
  let start = index;
  while (start >= 0 && events[start].type !== "turn/start") start--;
  if (start < 0) return;
  const turn = record(events[start].data).turn;
  if (!Number.isSafeInteger(turn)) return;
  let count = 0;
  let message: DshHistoryEvent | undefined;
  let step: unknown;
  let ended = false;
  for (let i = start + 1; i < events.length; i++) {
    const e = events[i];
    if (e.seq !== events[i-1].seq + 1 || e.type === "turn/start") return;
    const d = record(e.data);
    if (d.turn !== undefined && d.turn !== turn) return;
    const carried = requestIdOf(e);
    if (carried) {
      if (carried !== request || i !== index || ++count > 1) return;
    }
    if (e.type === "step/start") {
      step = d.step;
      message = undefined;
      ended = false;
    }
    if (e.type === "assistant/message") {
      const answer = carriedRequest(e.data);
      if (answer && answer !== request) return;
      if (ended || d.turn !== turn || d.step !== step || i <= index) return;
      message = e;
    }
    if (e.type === "step/end") ended = d.step === step && Number.isSafeInteger(step);
    if (e.type === "turn/end") {
      if (i <= index || count !== 1 || d.turn !== turn) return;
      const reason = record(d.reason).kind;
      if (typeof reason !== "string" || !reason) return;
      return { reason, message, ended };
    }
  }
}

function assistantText(message: DshHistoryEvent | undefined): string | undefined {
  if (!message) return undefined;
  const line = classifyDshHistoryEvent(message);
  if (line?.purpose === "message" && line.kind === "assistant") return line.text.trim() || undefined;
  return undefined;
}

export function finalTurn(events: DshHistoryEvent[], request: string) {
  const close = finalClose(events, request);
  return close?.status === "completed" && "summary" in close && !("truncated" in close) ? close.summary : undefined;
}

/** Terminal fact for one request. Missing text is empty, not an explicit quiet. */
export function finalClose(events: DshHistoryEvent[], request: string): TurnClose | undefined {
  const owned = ownedTurn(events, request);
  if (!owned) return;
  if (owned.reason === "completed" || owned.reason === "max-tokens") {
    const summary = owned.ended ? assistantText(owned.message) : undefined;
    if (owned.reason === "max-tokens") {
      return summary
        ? { status: "completed", truncated: true, reason: "max-tokens", summary }
        : { status: "completed", truncated: true, reason: "max-tokens" };
    }
    if (summary === "QUIET") return { status: "completed", quiet: true };
    if (summary) return { status: "completed", summary };
    if (!owned.message || owned.ended) return { status: "completed", empty: true };
    return;
  }
  if (owned.reason === "failed" || owned.reason === "error") {
    return { status: "failed", reason: owned.reason };
  }
  if (owned.reason === "cancelled" || owned.reason === "canceled" || owned.reason === "aborted") {
    return { status: "cancelled", reason: owned.reason };
  }
  return;
}

function conflicting(events: DshHistoryEvent[], request: string): boolean {
  const users = events.filter(event => requestIdOf(event) === request);
  if (users.length > 1) return true;
  if (users.length !== 1) return false;
  const index = events.indexOf(users[0]);
  let start = index;
  while (start >= 0 && events[start].type !== "turn/start") start--;
  if (start < 0) return false;
  for (let i = start + 1; i < events.length; i++) {
    const event = events[i];
    if (event.type === "turn/start") break;
    const other = requestIdOf(event);
    if (other && other !== request) return true;
    if (event.type !== "assistant/message") continue;
    const carried = carriedRequest(event.data);
    if (carried && carried !== request) return true;
  }
  return false;
}

function closeOf(scan: RequestScan): TurnClose | undefined {
  if (scan.verdict === "confirmed" && scan.summary && scan.summary !== "QUIET") {
    return { status: "completed", summary: scan.summary };
  }
  if (scan.verdict === "closed") return scan.close;
  return undefined;
}

async function hydrate() {
  if (loaded) return;
  loaded = true;
  if (!scanFile) {
    cacheCurrent = true;
    return;
  }
  let text: string;
  try {
    text = await readFile(scanFile, "utf8");
  } catch (error) {
    if (record(error).code === "ENOENT") {
      cacheCurrent = true;
      return;
    }
    throw scanStoreError(error);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = record(JSON.parse(text));
  } catch (error) {
    throw scanStoreError(error);
  }
  cacheCurrent = parsed.format === SCAN_FORMAT && parsed.algorithm === SCAN_ALGORITHM;
  const sessions = record(parsed.sessions);
  for (const [id, value] of Object.entries(sessions)) {
    const row = record(value);
    const events = new Map<number, DshHistoryEvent>();
    if (Array.isArray(row.events)) {
      for (const event of row.events) {
        const item = event as DshHistoryEvent;
        if (item && Number.isInteger(item.seq)) events.set(item.seq, item);
      }
    }
    const reachedStart = row.reachedStart === true;
    logs.set(id, {
      events,
      high: typeof row.high === "number" ? row.high : -1,
      covered: contiguousCovered(events, reachedStart),
      reachedStart,
    });
  }
  const requests = record(parsed.requests);
  for (const [key, value] of Object.entries(requests)) {
    const row = record(value);
    if (row.verdict !== "reading" && row.verdict !== "confirmed" && row.verdict !== "conflict" && row.verdict !== "closed") continue;
    if (!cacheCurrent && row.verdict !== "reading") continue;
    if (!Number.isInteger(row.upper)) continue;
    if (row.verdict === "reading" && !Number.isInteger(row.cursor)) continue;
    const close = closeFromRow(row.close);
    if (row.verdict === "closed" && !close) continue;
    const sessionId = key.split("\u0000")[0] ?? "";
    const covered = logs.get(sessionId)?.covered ?? -1;
    let anchor = typeof row.anchor === "number" ? row.anchor : -1;
    if (row.verdict === "reading" && anchor > covered) anchor = covered;
    scans.set(key, {
      verdict: row.verdict,
      upper: row.upper as number,
      anchor,
      ...(Number.isInteger(row.cursor) ? { cursor: row.cursor as number } : {}),
      ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
      ...(close ? { close } : {}),
    });
  }
}

function scanStoreError(error: unknown): Error {
  const tagged = error instanceof Error ? error : new Error(String(error));
  if (record(tagged).code !== "scan_store") Object.assign(tagged, { code: "scan_store" });
  return tagged;
}

async function persist() {
  const file = scanFile;
  if (!file) return;
  await enqueue(async () => {
    if (failWrites > 0) {
      failWrites -= 1;
      throw scanStoreError(new Error("turn scan store failed"));
    }
    const sessions: Record<string, unknown> = {};
    for (const [id, log] of logs) {
      sessions[id] = {
        high: log.high,
        covered: log.covered,
        reachedStart: log.reachedStart,
        events: [...log.events.values()].sort((a, b) => a.seq - b.seq),
      };
    }
    const requests: Record<string, RequestScan> = {};
    for (const [key, scan] of scans) requests[key] = scan;
    const body = JSON.stringify({ format: SCAN_FORMAT, algorithm: SCAN_ALGORITHM, sessions, requests });
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(temp, body, "utf8");
      await rename(temp, file);
      cacheCurrent = true;
    } catch (error) {
      throw scanStoreError(error);
    }
  });
}

function eventsUntil(log: SessionLog, upper: number): DshHistoryEvent[] {
  return [...log.events.values()].filter(event => event.seq <= upper).sort((a, b) => a.seq - b.seq);
}

function closeFromRow(value: unknown): TurnClose | undefined {
  const row = record(value);
  if (row.status === "completed" && row.truncated === true && row.reason === "max-tokens") {
    return typeof row.summary === "string" && row.summary
      ? { status: "completed", truncated: true, reason: "max-tokens", summary: row.summary }
      : { status: "completed", truncated: true, reason: "max-tokens" };
  }
  if (row.status === "completed" && typeof row.summary === "string" && row.summary && row.summary !== "QUIET") {
    return { status: "completed", summary: row.summary };
  }
  if (row.status === "completed" && row.quiet === true) return { status: "completed", quiet: true };
  if (row.status === "completed" && row.empty === true) return { status: "completed", empty: true };
  if ((row.status === "failed" || row.status === "cancelled") && typeof row.reason === "string" && row.reason) {
    return { status: row.status, reason: row.reason };
  }
  return undefined;
}

async function decide(key: string, id: string, request: string, upper: number): Promise<TurnClose | undefined> {
  const events = eventsUntil(sessionLog(id), upper);
  const close = finalClose(events, request);
  if (close?.status === "completed" && "summary" in close && !("truncated" in close) && close.summary !== "QUIET") {
    scans.set(key, { verdict: "confirmed", upper, anchor: sessionLog(id).covered, summary: close.summary, close });
    await persist();
    return close;
  }
  if (close) {
    scans.set(key, { verdict: "closed", upper, anchor: sessionLog(id).covered, close });
    await persist();
    return close;
  }
  if (conflicting(events, request)) {
    scans.set(key, { verdict: "conflict", upper, anchor: sessionLog(id).covered });
    await persist();
    return;
  }
  scans.delete(key);
  await persist();
}

/** Confirm only after the stored range through `upper` has no hole. */
async function settle(key: string, id: string, request: string, upper: number) {
  const log = sessionLog(id);
  if (!coveredThrough(log, upper)) {
    const seqs = [...log.events.keys()];
    const floor = seqs.length ? Math.min(...seqs) : 0;
    const cursor = gapCursor(log, upper, floor);
    if (cursor === undefined) return;
    scans.set(key, { verdict: "reading", upper, anchor: log.covered, cursor });
    await persist();
    return;
  }
  return decide(key, id, request, upper);
}

async function readTurnCloseScan(id: string, request: string): Promise<TurnClose | undefined> {
  const set = readers.get(id);
  if (set?.size !== 1) return;
  const [read] = set;
  await hydrate();
  const key = scanKey(id, request);
  const prior = scans.get(key);
  if (prior?.verdict === "confirmed" || prior?.verdict === "conflict" || prior?.verdict === "closed") {
    if (cacheCurrent && coveredThrough(sessionLog(id), prior.upper)) {
      return closeOf(prior);
    }
    scans.delete(key);
  }
  const held = scans.get(key);
  const log = sessionLog(id);
  let upper = held?.verdict === "reading" ? held.upper : undefined;
  let anchor = held?.verdict === "reading" ? held.anchor : log.covered;
  let cursor = held?.verdict === "reading" ? held.cursor : undefined;
  for (let page = 0; page < PAGE_BUDGET; page++) {
    const before = upper === undefined ? undefined : cursor;
    if (upper !== undefined && before === undefined) return;
    const batch = await read(before);
    const older = [...batch.events].sort((a, b) => a.seq - b.seq);
    if (!older.length) {
      if (!batch.hasMore && upper !== undefined) {
        log.reachedStart = true;
        advanceCovered(log);
        return settle(key, id, request, upper);
      }
      return;
    }
    if (upper === undefined) {
      upper = older[older.length - 1].seq;
      anchor = log.covered;
    }
    const limit = upper;
    const bounded = older.filter(event => event.seq <= limit);
    if (!bounded.length) return;
    const newest = bounded[bounded.length - 1].seq;
    const oldest = bounded[0].seq;
    const fillsGap = before !== undefined
      && !log.events.has(before - 1)
      && bounded.some(event => event.seq === before - 1);
    if (before !== undefined && !fillsGap) {
      if (newest >= before) return;
      if (newest !== before - 1 && !bounded.some(event => event.seq === before - 1)) return;
    }
    for (const event of bounded) log.events.set(event.seq, event);
    log.high = Math.max(log.high, newest);
    cursor = oldest;
    const stuck = gapCursor(log, limit, oldest);
    if (stuck !== undefined) cursor = stuck;
    if (!batch.hasMore) log.reachedStart = true;
    advanceCovered(log);
    const connected = log.reachedStart && anchor >= 0 && oldest <= anchor + 1;
    if (!batch.hasMore || connected || stuck !== undefined) return settle(key, id, request, limit);
    scans.set(key, { verdict: "reading", upper: limit, anchor, cursor });
    await persist();
  }
}

export async function readTurnClose(id: string, request: string) {
  return readTurnCloseScan(id, request);
}

export async function readTurnResult(id: string, request: string) {
  const close = await readTurnCloseScan(id, request);
  return close?.status === "completed" && "summary" in close && !("truncated" in close) && close.summary !== "QUIET"
    ? close.summary
    : undefined;
}
