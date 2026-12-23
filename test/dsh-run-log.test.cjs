const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { afterEach, describe, it } = require("node:test");
const { FileDshRunLog } = require("../dist");

const roots = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true })));
});

describe("FileDshRunLog", () => {
  it("returns an empty list when the journal file does not exist", async () => {
    const log = new FileDshRunLog(join(tmpdir(), "missing-dsh-runs.jsonl"));
    assert.deepEqual(await log.list(), []);
  });

  it("appends CLI runs and lists them in seq order", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-run-log-"));
    roots.push(root);
    const log = new FileDshRunLog(join(root, "runs.jsonl"));
    await log.append({
      run_id: "run-1",
      seq: 0,
      task: "Hello",
      stdout: "Hi",
      started_at: "2026-08-21T00:00:00.000Z",
      finished_at: "2026-08-21T00:00:01.000Z",
    });
    const listed = await log.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].run_id, "run-1");
  });

  it("keeps the latest journal state for the same seq", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-run-log-"));
    roots.push(root);
    const log = new FileDshRunLog(join(root, "runs.jsonl"));
    await log.append({
      run_id: "prompt-kept",
      seq: 0,
      task: "Hello",
      stdout: "",
      started_at: "2026-08-21T00:00:00.000Z",
      finished_at: "2026-08-21T00:00:00.000Z",
      request_id: "prompt-kept",
      status: "claimed",
    });
    await log.append({
      run_id: "prompt-kept",
      seq: 0,
      task: "Hello",
      stdout: "Hi",
      started_at: "2026-08-21T00:00:00.000Z",
      finished_at: "2026-08-21T00:00:01.000Z",
      request_id: "prompt-kept",
      status: "completed",
    });
    const listed = await log.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].status, "completed");
    assert.equal(listed[0].stdout, "Hi");
  });

  it("does not treat an uninitialized lock file as stale", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-run-log-"));
    roots.push(root);
    const path = join(root, "runs.jsonl");
    const log = new FileDshRunLog(path);
    await writeFile(`${path}.lock`, "", "utf8");
    let entered = false;
    const pending = log.exclusive(async () => {
      entered = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(entered, false);
    await rm(`${path}.lock`);
    await pending;
    assert.equal(entered, true);
  });

  it("reclaims a dead lock without letting two owners enter", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-run-log-"));
    roots.push(root);
    const path = join(root, "runs.jsonl");
    await writeFile(`${path}.lock`, "999999:dead", "utf8");
    const first = new FileDshRunLog(path);
    const second = new FileDshRunLog(path);
    let holders = 0;
    let maxHolders = 0;
    const enter = async () => {
      holders += 1;
      maxHolders = Math.max(maxHolders, holders);
      await new Promise((resolve) => setTimeout(resolve, 30));
      holders -= 1;
    };
    await Promise.all([first.exclusive(enter), second.exclusive(enter)]);
    assert.equal(maxHolders, 1);
  });
});
