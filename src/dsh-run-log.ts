import { link, open, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { DshCliRun, DshHistoryEvent } from "./dsh-cli-client";

export interface DshRunLog {
  list(): Promise<DshCliRun[]>;
  append(run: DshCliRun): Promise<void>;
  listEvents(): Promise<DshHistoryEvent[]>;
  appendEvents(events: DshHistoryEvent[]): Promise<void>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
}

const pathChains = new Map<string, Promise<unknown>>();

export class MemoryDshRunLog implements DshRunLog {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly events: DshHistoryEvent[] = [];

  constructor(private readonly runs: DshCliRun[] = []) {}

  async list(): Promise<DshCliRun[]> {
    return foldRuns(this.runs);
  }

  async append(run: DshCliRun): Promise<void> {
    const index = this.runs.findIndex((row) => row.seq === run.seq);
    if (index >= 0) this.runs[index] = run;
    else this.runs.push(run);
  }

  async listEvents(): Promise<DshHistoryEvent[]> {
    return foldEvents(this.events);
  }

  async appendEvents(events: DshHistoryEvent[]): Promise<void> {
    this.events.push(...events);
  }

  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
}

export class FileDshRunLog implements DshRunLog {
  constructor(private readonly path: string) {}

  async list(): Promise<DshCliRun[]> {
    return foldRuns(await readJsonl<DshCliRun>(this.path));
  }

  async append(run: DshCliRun): Promise<void> {
    await appendJsonl(this.path, run);
  }

  async listEvents(): Promise<DshHistoryEvent[]> {
    return foldEvents(await readJsonl<DshHistoryEvent>(`${this.path}.events`));
  }

  async appendEvents(events: DshHistoryEvent[]): Promise<void> {
    for (const event of events) await appendJsonl(`${this.path}.events`, event);
  }

  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const previous = pathChains.get(this.path) ?? Promise.resolve();
    const run = previous.then(() => withFileLock(`${this.path}.lock`, work), () => withFileLock(`${this.path}.lock`, work));
    pathChains.set(this.path, run.then(() => undefined, () => undefined));
    return run;
  }
}

function foldRuns(runs: DshCliRun[]): DshCliRun[] {
  const latest = new Map<number, DshCliRun>();
  for (const run of runs) latest.set(run.seq, run);
  return [...latest.values()].sort((left, right) => left.seq - right.seq);
}

function foldEvents(events: DshHistoryEvent[]): DshHistoryEvent[] {
  const latest = new Map<number, DshHistoryEvent>();
  for (const event of events) latest.set(event.seq, event);
  return [...latest.values()].sort((left, right) => left.seq - right.seq);
}

async function readJsonl<T>(path: string): Promise<T[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  return text.split(/\r?\n/).flatMap((line) => {
    if (line.trim().length === 0) return [];
    return [JSON.parse(line) as T];
  });
}

async function appendJsonl(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const handle = await open(path, "a");
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
  } finally {
    await handle.close();
  }
}

async function withFileLock<T>(lockPath: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${randomUUID()}`;
  for (let attempt = 0; attempt < 200; attempt++) {
    const tmp = `${lockPath}.${process.pid}.${randomUUID()}`;
    try {
      await writeFile(tmp, token, "utf8");
      await link(tmp, lockPath);
      try {
        return await work();
      } finally {
        await releaseLock(lockPath, token);
      }
    } catch (error) {
      if (!isExist(error)) throw error;
      await reclaimStaleLock(lockPath);
      await delay(10);
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }
  throw new Error("DSH CLI journal is busy");
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    const current = (await readFile(lockPath, "utf8")).trim();
    if (current === token) await unlink(lockPath);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

async function reclaimStaleLock(lockPath: string): Promise<void> {
  let token: string;
  try {
    token = (await readFile(lockPath, "utf8")).trim();
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  // An empty or partial lock is still being initialized. Do not steal it.
  if (!token || !deadOwner(token)) return;
  const dest = `${lockPath}.reclaim.${randomUUID()}`;
  try {
    await rename(lockPath, dest);
  } catch (error) {
    if (isNotFound(error) || isExist(error)) return;
    throw error;
  }
  const moved = (await readFile(dest, "utf8").catch(() => "")).trim();
  if (moved === token) {
    await unlink(dest).catch(() => undefined);
    return;
  }
  try {
    await link(dest, lockPath);
  } catch {
    // Another owner already holds the lock path.
  }
  await unlink(dest).catch(() => undefined);
}

function deadOwner(token: string): boolean {
  const pid = Number(token.split(":")[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isObject(error) && error.code === "ESRCH";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNotFound(error: unknown): boolean {
  return isObject(error) && error.code === "ENOENT";
}

function isExist(error: unknown): boolean {
  return isObject(error) && error.code === "EEXIST";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
