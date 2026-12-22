import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { DshHistoryEvent, DshHistoryPage } from "./dsh-cli-client";
import { classifyDshHistoryEvent } from "./dsh-session-poll-connector";

type Reader = (beforeSeq?: number) => Promise<DshHistoryPage>;
const readers = new Map<string, Set<Reader>>();
const PAGE_BUDGET = 16;

interface SessionLog {
  events: Map<number, DshHistoryEvent>;
  /** Highest seq observed. A later page may still be missing below it. */
  high: number;
  /** Highest seq of the gap-free prefix. Shared scans may anchor only on this. */
  covered: number;
  reachedStart: boolean;
}

type Verdict = "reading" | "confirmed" | "conflict";

interface RequestScan {
  verdict: Verdict;
  upper: number;
  /** Highest seq already indexed when this upper bound started. */
  anchor: number;
  /** Next page starts before this seq. It is the oldest seq of the page just read. */
  cursor?: number;
  summary?: string;
}

const logs = new Map<string, SessionLog>();
const scans = new Map<string, RequestScan>();
let scanFile: string | undefined;
let loaded = false;
let failWrites = 0;
let chain: Promise<void> = Promise.resolve();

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

// Read the native ordered log, not the channel projection which folds outbound echoes.
// Refuse partial turns, merged requests and non-final tool steps.
export function finalTurn(events: DshHistoryEvent[], request: string) {
  const users = events.filter(e => e.type === "user/message" && record(record(e.data).source).rpcId === request);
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
    if (e.type === "user/message" && record(d.source).kind === "user") {
      if (i !== index || ++count > 1) return;
    }
    if (e.type === "step/start") {
      step = d.step;
      message = undefined;
      ended = false;
    }
    if (e.type === "assistant/message") {
      const carried = carriedRequest(e.data);
      if (carried && carried !== request) return;
      if (ended || d.turn !== turn || d.step !== step || i <= index) return;
      message = e;
    }
    if (e.type === "step/end") ended = d.step === step && Number.isSafeInteger(step);
    if (e.type === "turn/end") {
      if (i <= index || count !== 1 || d.turn !== turn) return;
      const reason = record(d.reason).kind;
      if (reason !== "completed" || !message || !ended) return;
      const line = classifyDshHistoryEvent(message);
      if (line?.purpose === "message" && line.kind === "assistant") return line.text.trim() || undefined;
      return;
    }
  }
}

function conflicting(events: DshHistoryEvent[], request: string): boolean {
  const users = events.filter(e => e.type === "user/message" && record(record(e.data).source).rpcId === request);
  if (users.length > 1) return true;
  if (users.length !== 1) return false;
  const index = events.indexOf(users[0]);
  let start = index;
  while (start >= 0 && events[start].type !== "turn/start") start--;
  if (start < 0) return false;
  for (let i = start + 1; i < events.length; i++) {
    const event = events[i];
    if (event.type === "turn/start") break;
    if (event.type !== "assistant/message") continue;
    const carried = carriedRequest(event.data);
    if (carried && carried !== request) return true;
  }
  return false;
}

async function hydrate() {
  if (loaded) return;
  loaded = true;
  if (!scanFile) return;
  let text: string;
  try {
    text = await readFile(scanFile, "utf8");
  } catch (error) {
    if (record(error).code === "ENOENT") return;
    throw scanStoreError(error);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = record(JSON.parse(text));
  } catch (error) {
    throw scanStoreError(error);
  }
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
    if (row.verdict !== "reading" && row.verdict !== "confirmed" && row.verdict !== "conflict") continue;
    if (!Number.isInteger(row.upper)) continue;
    if (row.verdict === "reading" && !Number.isInteger(row.cursor)) continue;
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
    const body = JSON.stringify({ sessions, requests });
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(temp, body, "utf8");
      await rename(temp, file);
    } catch (error) {
      throw scanStoreError(error);
    }
  });
}

function eventsUntil(log: SessionLog, upper: number): DshHistoryEvent[] {
  return [...log.events.values()].filter(event => event.seq <= upper).sort((a, b) => a.seq - b.seq);
}

async function decide(key: string, id: string, request: string, upper: number) {
  const events = eventsUntil(sessionLog(id), upper);
  const summary = finalTurn(events, request);
  if (summary) {
    scans.set(key, { verdict: "confirmed", upper, anchor: sessionLog(id).covered, summary });
    await persist();
    return summary;
  }
  if (conflicting(events, request)) {
    scans.set(key, { verdict: "conflict", upper, anchor: sessionLog(id).covered });
    await persist();
    return;
  }
  scans.delete(key);
  await persist();
}

export async function readTurnResult(id: string, request: string) {
  const set = readers.get(id);
  if (set?.size !== 1) return;
  const [read] = set;
  await hydrate();
  const key = scanKey(id, request);
  const prior = scans.get(key);
  if (prior?.verdict === "confirmed") return prior.summary;
  if (prior?.verdict === "conflict") return;
  const log = sessionLog(id);
  let upper = prior?.verdict === "reading" ? prior.upper : undefined;
  let anchor = prior?.verdict === "reading" ? prior.anchor : log.covered;
  let cursor = prior?.verdict === "reading" ? prior.cursor : undefined;
  for (let page = 0; page < PAGE_BUDGET; page++) {
    const before = upper === undefined ? undefined : cursor;
    if (upper !== undefined && before === undefined) return;
    const batch = await read(before);
    const older = [...batch.events].sort((a, b) => a.seq - b.seq);
    if (!older.length) {
      if (!batch.hasMore && upper !== undefined) {
        log.reachedStart = true;
        advanceCovered(log);
        return decide(key, id, request, upper);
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
    if (before !== undefined && newest >= before) return;
    if (before !== undefined && newest !== before - 1 && !bounded.some(event => event.seq === before - 1)) return;
    for (const event of bounded) log.events.set(event.seq, event);
    log.high = Math.max(log.high, newest);
    cursor = oldest;
    if (!batch.hasMore) log.reachedStart = true;
    advanceCovered(log);
    const connected = log.reachedStart && anchor >= 0 && oldest <= anchor + 1;
    if (!batch.hasMore || connected) return decide(key, id, request, limit);
    scans.set(key, { verdict: "reading", upper: limit, anchor, cursor });
    await persist();
  }
}
