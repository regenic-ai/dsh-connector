const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  DshWebRpcClient, dshSessionDriver: driver, bindDshSessionCancel, dropDshSessionCancel,
} = require("../dist");

function account(t, id, answer) {
  const row = driver.install({ id, org_id: "org", config: {
    transport: "web", platform_wallet: "on", base_url: "http://127.0.0.1:3080",
  }, now: new Date().toISOString() });
  const calls = [];
  const fetch = async (url, init) => {
    const rpc = JSON.parse(init.body);
    calls.push(rpc.method);
    assert.equal(url, "http://127.0.0.1:3080/api/" + rpc.method);
    if (rpc.method === "account/getBalance") {
      const client = rpc.payload.args.client;
      assert.ok(client.version && client.locale && Number.isInteger(client.timezoneOffsetSeconds));
    }
    const value = answer(rpc.method);
    if (value instanceof Response) return value;
    return Response.json({ type: "server-response", rpcId: rpc.rpcId, result: { ok: true, value } });
  };
  bindDshSessionCancel(row, {}, {}, fetch);
  t.after(() => dropDshSessionCancel(row.id));
  return { row, calls, read: () => driver.observeConnection(row) };
}

test("wallet snapshots preserve precision, currencies and bonus eligibility without user data", async t => {
  const data = { status: "ready", value: [{ currency: "USD", balance: "0E-16" }],
    bonusWallets: [{ currency: "CNY", balance: "1e-400", id: "private" }] };
  const a = account(t, "one", () => data);
  const b = account(t, "two", () => ({ ...data, bonusWallets: [] }));
  const snapshot = await a.read();
  assert.deepEqual(snapshot.quotas, [
    { kind: "platform_credit", unit: "funded_wallets", scope: "agent_start", remaining: 1, unlimited: false },
    { kind: "purchased", unit: "USD", remaining_decimal: "0E-16", unlimited: false },
    { kind: "bonus", unit: "CNY", remaining_decimal: "1e-400", unlimited: false },
  ]);
  assert.equal((await b.read()).quotas[0].remaining, 0);
  assert.equal((await a.read()).authorization, "authenticated");
  for (const config of [{ platform_wallet: "off" }, { session_id: "pin" }, { transport: "cli" }]) {
    const other = { ...a.row, config: { ...a.row.config, ...config } };
    await driver.observeConnection(other);
  }
  dropDshSessionCancel(a.row.id);
  assert.equal((await a.read()).authorization, "unknown");
  assert.deepEqual(a.calls, ["account/getBalance", "account/getBalance"]);
  assert.deepEqual(b.calls, ["account/getBalance"]);
});

test("null only establishes sign-out after getState, malformed and failed balances stay unknown", async t => {
  let result = null;
  let status = "credential-stored";
  const a = account(t, "session", method => method === "account/getState" ? { status } : result);
  assert.deepEqual(await a.read(), { authorization: "unknown" });
  status = "signed-out";
  assert.deepEqual(await a.read(), { authorization: "unauthenticated" });
  for (result of [{ status: "failed" }, { status: "ready", value: [{ currency: "CNY", balance: "broken" }], bonusWallets: [] }]) {
    assert.deepEqual(await a.read(), { authorization: "unknown" });
  }
});

test("429 during wallet read suppresses further reads only on that installation", async t => {
  const a = account(t, "limited", () => new Response("secret", { status: 429, headers: { "Retry-After": "90" } }));
  const start = Date.now();
  const result = await a.read();
  assert.ok(Date.parse(result.agent_retry_at) >= start + 90000);
  assert.deepEqual(await a.read(), result);
  assert.equal(a.calls.length, 1);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

test("HTTP 429 on connect, create and prompt carries a structured retry delay without replay", async () => {
  for (const phase of ["connect", "create", "prompt"]) {
    let calls = 0;
    const deadline = new Date(Date.now() + 60000).toUTCString();
    const client = new DshWebRpcClient({
      base_url: "https://example.invalid", access_token: phase === "connect" ? "fixture" : undefined,
      fetch: async () => {
        calls++;
        return new Response("sensitive", { status: 429, headers: {
          "Retry-After": phase === "connect" ? "12" : phase === "create" ? deadline : "-1",
        } });
      },
    });
    const start = Date.now();
    await assert.rejects(phase === "prompt" ? client.sessionPrompt({ sessionId: "s", text: "hi" }) : client.sessionCreate(), err => {
      assert.equal(err.code, "throttled");
      assert.equal(err.message.includes("sensitive"), false);
      const signal = err.agent_start_failure;
      assert.equal(signal.kind, "throttled");
      if (phase === "create") {
        assert.ok(signal.retry_after_ms >= Date.parse(deadline) - Date.now());
        assert.ok(signal.retry_after_ms <= Date.parse(deadline) - start);
      } else assert.equal(signal.retry_after_ms, phase === "connect" ? 12000 : undefined);
      return true;
    });
    assert.equal(calls, 1);
  }
});
