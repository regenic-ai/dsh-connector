import { open, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { DshCliRun } from "./dsh-cli-client";

export interface DshRunLog {
  list(): Promise<DshCliRun[]>;
  append(run: DshCliRun): Promise<void>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
}

const pathChains = new Map<string, Promise<unknown>>();

export class MemoryDshRunLog implements DshRunLog {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly runs: DshCliRun[] = []) {}

  async list(): Promise<DshCliRun[]> {
    return foldRuns(this.runs);
  }

  async append(run: DshCliRun): Promise<void> {
    const index = this.runs.findIndex((row) => row.seq === run.seq);
    if (index >= 0) this.runs[index] = run;
    else this.runs.push(run);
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
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
    return foldRuns(text.split(/\r?\n/).flatMap((line) => {
      if (line.trim().length === 0) {
        return [];
      }
      return [JSON.parse(line) as DshCliRun];
    }));
  }

  async append(run: DshCliRun): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const handle = await open(this.path, "a");
    try {
      await handle.writeFile(`${JSON.stringify(run)}\n`, "utf8");
    } finally {
      await handle.close();
    }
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

async function withFileLock<T>(lockPath: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(String(process.pid), "utf8");
        return await work();
      } finally {
        await handle.close();
        await unlink(lockPath).catch(() => undefined);
      }
    } catch (error) {
      if (!isExist(error)) throw error;
      if (await staleLock(lockPath)) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      await delay(10);
    }
  }
  throw new Error("DSH CLI journal is busy");
}

async function staleLock(lockPath: string): Promise<boolean> {
  try {
    const pid = Number((await readFile(lockPath, "utf8")).trim());
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isNotFound(error) || (isObject(error) && error.code === "ESRCH");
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
