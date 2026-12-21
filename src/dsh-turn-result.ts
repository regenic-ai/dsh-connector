import type { DshHistoryEvent, DshHistoryPage } from "./dsh-cli-client";
import { classifyDshHistoryEvent } from "./dsh-session-poll-connector";

type Reader = (beforeSeq?: number) => Promise<DshHistoryPage>;
const readers = new Map<string, Set<Reader>>();

export function bindTurnHistory(id: string, read: Reader) {
  const set = readers.get(id) ?? new Set<Reader>();
  set.add(read);
  readers.set(id, set);
  return () => {
    set.delete(read);
    if (!set.size) readers.delete(id);
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function carriedRequest(data: unknown): string | undefined {
  const id = record(record(data).source).rpcId;
  return typeof id === "string" && /^[\x21-\x7e]{1,128}$/.test(id) ? id : undefined;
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

export async function readTurnResult(id: string, request: string) {
  const set = readers.get(id);
  if (set?.size !== 1) return;
  const [read] = set;
  let events: DshHistoryEvent[] = [];
  for (let page = 0; page < 16; page++) {
    const batch = await read(events[0]?.seq);
    if (!batch.events.length) return;
    const older = [...batch.events].sort((a,b) => a.seq - b.seq);
    if (events.length && older[older.length - 1].seq >= events[0].seq) return;
    events = older.concat(events);
    if (!batch.hasMore) return finalTurn(events, request);
  }
}
