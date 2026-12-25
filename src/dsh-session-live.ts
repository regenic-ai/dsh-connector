import type { DshHistoryEvent } from "./dsh-cli-client";

const hubs = new Map<string, DshSessionLiveHub>();

export const DSH_WAIT_DEBOUNCE_MS = 20;
/** Events kept per session until the next poll drains them. */
export const DSH_LIVE_BUFFER_MAX = 200;

export function dshLiveHubFor(installationId: string): DshSessionLiveHub {
  let hub = hubs.get(installationId);
  if (!hub) {
    hub = new DshSessionLiveHub();
    hubs.set(installationId, hub);
  }
  return hub;
}

export function dropDshLiveHub(installationId: string): void {
  hubs.get(installationId)?.stop();
  hubs.delete(installationId);
}

/**
 * Live sysout for one DSH web install. Offered events land here; poll drains
 * them without advancing the history cursor. Wait listeners are the absentee
 * notify fd (session projections, live prompts, mux reconnect).
 */
export class DshSessionLiveHub {
  private readonly buffers = new Map<string, DshHistoryEvent[]>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  offer(sessionId: string, event: DshHistoryEvent): boolean {
    // The buffer cap drops the oldest undrained frame. It does not drop a type.
    if (this.stopped || event.type.trim().length === 0) {
      return false;
    }
    const bucket = this.buffers.get(sessionId) ?? [];
    if (bucket.some((item) => item.seq === event.seq)) {
      this.buffers.set(sessionId, bucket);
      return false;
    }
    bucket.push(event);
    if (bucket.length > DSH_LIVE_BUFFER_MAX) {
      bucket.splice(0, bucket.length - DSH_LIVE_BUFFER_MAX);
    }
    this.buffers.set(sessionId, bucket);
    return true;
  }

  drain(sessionId: string): DshHistoryEvent[] {
    const events = this.buffers.get(sessionId) ?? [];
    this.buffers.delete(sessionId);
    return events;
  }

  wait(sessionId: string, listener: () => void): () => void {
    let bucket = this.waiters.get(sessionId);
    if (!bucket) {
      bucket = new Set();
      this.waiters.set(sessionId, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.waiters.get(sessionId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.waiters.delete(sessionId);
        this.clearTimer(sessionId);
      }
    };
  }

  notify(sessionId: string): void {
    if (this.stopped || !this.waiters.get(sessionId)?.size) {
      return;
    }
    this.clearTimer(sessionId);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.fire(sessionId);
    }, DSH_WAIT_DEBOUNCE_MS);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }

  notifyReconnect(): void {
    for (const sessionId of this.waiters.keys()) {
      this.notify(sessionId);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const sessionId of [...this.timers.keys()]) {
      this.clearTimer(sessionId);
    }
    this.waiters.clear();
    this.buffers.clear();
  }

  private fire(sessionId: string): void {
    const listeners = [...(this.waiters.get(sessionId) ?? [])];
    for (const listener of listeners) {
      listener();
    }
  }

  private clearTimer(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.timers.delete(sessionId);
  }
}
