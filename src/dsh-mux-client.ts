import { DshWebRpcClient, type DshMuxConnection } from "./dsh-rpc-client";
import {
  dshMuxOpenFrame,
  openDshMuxSocket,
  type DshMuxOpen,
  type DshMuxSocket,
} from "./dsh-mux-socket";
import { DSH_EVENTS_SETTLE_MS, DshPromptStore } from "./dsh-prompt-store";
import type { DshSessionLiveHub } from "./dsh-session-live";

export { openDshMuxSocket, type DshMuxOpen, type DshMuxSocket };

/** Host-wide live stream: one projection frame per Session state change. */
export const DSH_CONTROL_STREAM_ID = "regenic-session-control";
/** Gateway-owned forwarded Host events; owner Peers that declare `answer` receive pending waterfalls. */
export const DSH_EVENTS_STREAM_ID = "regenic-remote-events";

type MuxClient = Pick<DshWebRpcClient, "muxConnection" | "remoteEventResult">;

export class DshMuxSubscriber {
  private stopped = false;
  private socket: DshMuxSocket | null = null;
  private connection: DshMuxConnection | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private delayMs = 1_000;

  constructor(
    private readonly client: MuxClient,
    private readonly store: DshPromptStore,
    private readonly open: DshMuxOpen = openDshMuxSocket,
    private readonly live?: Pick<DshSessionLiveHub, "notify" | "notifyReconnect">,
    private readonly settleMs = DSH_EVENTS_SETTLE_MS,
  ) {}

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearSettle();
    this.socket?.close();
    this.socket = null;
    this.connection = null;
    this.store.disconnect();
  }

  acceptMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return;
    }
    if (!isObject(parsed)) return;
    if (parsed.streamId === DSH_CONTROL_STREAM_ID) this.acceptControlFrame(parsed);
    else if (parsed.streamId === DSH_EVENTS_STREAM_ID) this.acceptEventFrame(parsed);
  }

  /** `session/control` frames wake the matching Session poll and carry `userQuestions`. */
  private acceptControlFrame(parsed: Record<string, unknown>): void {
    if (parsed.type !== "item") {
      if (parsed.type === "error" || parsed.type === "end") this.restart();
      return;
    }
    if (!isObject(parsed.value)) return;
    const frame = parsed.value;
    if (frame.type === "baseline") {
      this.store.controlBaseline(isObject(frame.value) ? frame.value.projections : undefined);
      this.live?.notifyReconnect();
    } else if (frame.type === "projection" && typeof frame.sessionId === "string") {
      this.store.controlChanges(frame.sessionId, frame.changes);
      this.live?.notify(frame.sessionId);
    }
  }

  private acceptEventFrame(parsed: Record<string, unknown>): void {
    if (parsed.type !== "item") {
      if (parsed.type === "error" || parsed.type === "end") this.restart();
      return;
    }
    if (!isObject(parsed.value)) return;
    const frame = parsed.value;
    if (frame.type === "ready" && typeof frame.clientId === "string" && this.connection) {
      const connection = this.connection;
      const clientId = frame.clientId;
      this.store.eventsReady((eventId, value) =>
        this.client.remoteEventResult(connection, {
          clientId,
          eventId,
          outcome: { kind: "result", value },
        }));
      this.clearSettle();
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        for (const sessionId of this.store.settleEvents()) this.live?.notify(sessionId);
        this.live?.notifyReconnect();
      }, this.settleMs);
      this.settleTimer.unref?.();
      return;
    }
    const sessionId = frame.type === "waterfall"
      ? this.store.offerWaterfall(frame)
      : frame.type === "cancel" && typeof frame.eventId === "string"
        ? this.store.cancelEvent(frame.eventId)
        : undefined;
    if (sessionId) this.live?.notify(sessionId);
  }

  private async connect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      const connection = await this.client.muxConnection("answer");
      const socket = await this.open({
        url: connection.url,
        cookie: connection.cookie,
        onMessage: (data) => this.acceptMessage(data),
        onClose: () => {
          if (this.socket === socket) this.scheduleReconnect();
        },
      });
      if (this.stopped) {
        socket.close();
        return;
      }
      this.socket = socket;
      this.connection = connection;
      socket.send(dshMuxOpenFrame(DSH_CONTROL_STREAM_ID, "session/control", {}));
      socket.send(dshMuxOpenFrame(DSH_EVENTS_STREAM_ID, "$events", {}));
      this.delayMs = 1_000;
    } catch {
      this.scheduleReconnect();
    }
  }

  /** A logical stream ended while its socket stays open; both streams reopen on a new socket. */
  private restart(): void {
    const socket = this.socket;
    if (!socket) return;
    this.scheduleReconnect();
    socket.close();
  }

  private scheduleReconnect(): void {
    this.socket = null;
    this.connection = null;
    this.clearSettle();
    this.store.disconnect();
    this.live?.notifyReconnect();
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const delay = this.delayMs;
    this.delayMs = Math.min(this.delayMs * 2, 15_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearSettle(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
