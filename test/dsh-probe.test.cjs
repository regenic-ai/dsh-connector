const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { LOCAL_PROXY_HINT } = require("@regenic/connector-contract");
const {
  dshCliCatalogHint,
  dshSessionDriver,
  dshWebCatalogHint,
  probeDshCatalog,
  resetDshProbeCache,
} = require("../dist");

describe("DSH catalog probe", () => {
  it("tells the user to start dsh web, or install dsh first", () => {
    assert.equal(
      dshWebCatalogHint({ up: false, command_present: false, hosted: false }),
      "probe.webMissing",
    );
    assert.equal(
      dshWebCatalogHint({ up: false, command_present: true, hosted: false }),
      "probe.webDown",
    );
    assert.equal(
      dshWebCatalogHint({ up: true, command_present: true, hosted: false }),
      "probe.webReady",
    );
    assert.equal(
      dshWebCatalogHint({
        up: true,
        auth_required: true,
        command_present: true,
        hosted: false,
      }),
      "probe.webUnauthorized",
    );
    assert.deepEqual(
      dshWebCatalogHint({
        up: false,
        command_present: true,
        hosted: false,
        network_kind: "proxy",
      }),
      { literal: LOCAL_PROXY_HINT },
    );
    assert.equal(dshCliCatalogHint(false), "probe.cliMissing");
    assert.equal(dshCliCatalogHint(true), "probe.cliReady");
    const { dshCliVersionHint, DSH_CLI_VERSION } = require("../dist");
    assert.equal(dshCliVersionHint(undefined), "probe.cliMissing");
    assert.equal(dshCliVersionHint("0.0.1"), "probe.cliVersion");
    assert.equal(dshCliVersionHint(DSH_CLI_VERSION), "probe.cliReady");
    assert.equal(DSH_CLI_VERSION, "0.3.0-rc.5");
    for (const older of ["0.2.2-rc.5", "0.3.0-rc.4", "0.3.0-alpha.9", "0.3.0-beta.9"]) {
      assert.equal(dshCliVersionHint(older), "probe.cliVersion", older);
    }
    for (const newer of ["0.3.0-rc.6", "0.3.0-rc.10", "0.3.0", "0.3.1", "0.4.0-alpha.1", "1.0.0", "v0.3.0-rc.5"]) {
      assert.equal(dshCliVersionHint(newer), "probe.cliReady", newer);
    }
    assert.equal(dshCliVersionHint("not-a-version"), "probe.cliVersion");
  });

  it("probes dsh web and the local dsh binary from the driver", async () => {
    resetDshProbeCache();
    const fetches = [];
    const probe = await probeDshCatalog({
      env: {},
      now: () => 1,
      async fetch(url, init) {
        fetches.push({ url: String(url), method: init?.method });
        throw new Error("down");
      },
      async connect() {
        return "refused";
      },
      async probeCommand() {
        return false;
      },
    });
    assert.deepEqual(fetches, [
      { url: "http://127.0.0.1:3080/api/session/list", method: "POST" },
    ]);
    assert.equal(probe.services["dsh-web"].ready, false);
    assert.equal(probe.services["dsh-web"].hint, "probe.webMissing");
    assert.equal(probe.services["dsh-cli"].ready, false);
    assert.equal(typeof dshSessionDriver.probeCatalog, "function");
    resetDshProbeCache();
  });

  it("warns when fetch fails but the local port still accepts TCP", async () => {
    resetDshProbeCache();
    const probe = await probeDshCatalog({
      env: {},
      now: () => 1,
      async fetch() {
        throw new Error("fetch failed");
      },
      async connect() {
        return "ok";
      },
      async probeCommand() {
        return true;
      },
    });
    assert.equal(probe.services["dsh-web"].ready, false);
    assert.deepEqual(probe.services["dsh-web"].hint, { literal: LOCAL_PROXY_HINT });
    resetDshProbeCache();
  });

  it("marks dsh web ready without looking up the binary", async () => {
    resetDshProbeCache();
    let lookedUp = 0;
    const probe = await probeDshCatalog({
      env: {},
      now: () => 1,
      async fetch() {
        return Response.json({
          type: "server-response",
          rpcId: "catalog-probe",
          result: { ok: true, value: { items: [], hasMore: false } },
        });
      },
      async probeCommand() {
        lookedUp += 1;
        return false;
      },
    });
    assert.equal(probe.services["dsh-web"].ready, true);
    assert.equal(probe.services["dsh-web"].hint, "probe.webReady");
    assert.equal(probe.services["dsh-cli"].ready, true);
    assert.equal(lookedUp, 0);
    resetDshProbeCache();
  });

  it("asks for a token when dsh web rejects the current credential", async () => {
    resetDshProbeCache();
    const fetches = [];
    const probe = await probeDshCatalog({
      env: { REGENIC_DSH_TOKEN: "test-token" },
      now: () => 1,
      inspectListener: async () => "local",
      async fetch(url, init) {
        fetches.push({ url: String(url), headers: init.headers });
        return new Response("no", { status: 401 });
      },
    });
    assert.equal(probe.services["dsh-web"].ready, false);
    assert.equal(probe.services["dsh-web"].hint, "probe.webUnauthorized");
    assert.equal(probe.services["dsh-token"].ready, false);
    assert.equal(probe.services["dsh-token"].hint, "probe.webUnauthorized");
    assert.match(fetches[0].url, /\/connect\?token=test-token&interactions=none/u);
    assert.equal(fetches[0].headers.authorization, undefined);
    resetDshProbeCache();
  });

  it("reports an incompatible DSH API route instead of ready", async () => {
    resetDshProbeCache();
    const probe = await probeDshCatalog({
      env: { REGENIC_DSH_TOKEN: "test-token" },
      now: () => 1,
      async fetch(url) {
        if (String(url).includes("/connect?")) {
          return new Response(null, {
            status: 302,
            headers: {
              location: "./api/remote.mux",
              "set-cookie": "dsh-auth-test=api-cookie; Path=/",
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(probe.services["dsh-web"].ready, false);
    assert.equal(probe.services["dsh-web"].hint, "probe.webIncompatible");
    assert.equal(probe.services["dsh-web"].phase, "outdated");
    assert.ok(probe.services["dsh-web"].required_version);
    assert.equal(probe.services["dsh-token"].ready, true);
    resetDshProbeCache();
  });

  it("treats a dsh older than the minimum as not installed for this connector", async () => {
    resetDshProbeCache();
    const probe = await probeDshCatalog({
      env: {},
      now: () => 1,
      async fetch() {
        throw new Error("down");
      },
      async connect() {
        return "refused";
      },
      async probeVersion() {
        return "0.3.0-rc.4";
      },
    });
    assert.equal(probe.services["dsh-cli"].ready, false);
    assert.equal(probe.services["dsh-cli"].hint, "probe.cliVersion");
    assert.equal(probe.services["dsh-cli"].phase, "outdated");
    assert.equal(probe.services["dsh-cli"].required_version, "0.3.0-rc.5");
    assert.equal(probe.services["dsh-cli"].found_version, "0.3.0-rc.4");
    resetDshProbeCache();
  });
});

it("does not offer a token or send credentials to a known forwarding process", async () => {
  resetDshProbeCache();
  let requests = 0;
  const probe = await probeDshCatalog({
    env: { REGENIC_DSH_TOKEN: "saved" },
    inspectListener: async (port) => { assert.equal(port, 3080); return "foreign"; },
    probeCommand: async () => true,
    fetch: async () => { requests++; return new Response("", { status: 401 }); },
  });
  assert.equal(requests, 0);
  assert.deepEqual(probe.services["dsh-web"].hint, {
    key: "probe.wrongTarget",
    params: { port: "3080" },
  });
  assert.deepEqual(probe.services["dsh-token"].hint, {
    key: "probe.wrongTarget",
    params: { port: "3080" },
  });
  resetDshProbeCache();
});

it("requires a local web process before diagnosing a rejected local token", async () => {
  const { isLocalDshCommand } = require("../dist/dsh-listener");
  assert.equal(isLocalDshCommand("/usr/bin/ssh -L 3080:localhost:3080 host dsh web"), false);
  assert.equal(isLocalDshCommand("/usr/bin/node /opt/bin/dsh web --port 3080"), true);
  assert.equal(isLocalDshCommand("dsh web"), true);
  assert.equal(isLocalDshCommand("node /tmp/npx/node_modules/.bin/dsh web"), true);
  assert.equal(isLocalDshCommand("node /opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js web --port 3080"), true);
  assert.equal(isLocalDshCommand("node /usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js web"), true);
  const { DshWebRpcClient } = require("../dist/dsh-rpc-client");
  const client = new DshWebRpcClient({
    base_url: "http://127.0.0.1:4080",
    inspectListener: async (port) => { assert.equal(port, 4080); return "unknown"; },
    fetch: async () => new Response("", { status: 401 }),
  });
  await assert.rejects(client.sessionList(), { code: "wrong_target", message: /4080/ });
});

it("does not accept a forwarded service even when no token is configured", async () => {
  resetDshProbeCache();
  let requests = 0;
  const probe = await probeDshCatalog({
    env: {},
    inspectListener: async () => "foreign",
    probeCommand: async () => true,
    fetch: async () => { requests++; return new Response("", { status: 200 }); },
  });
  assert.equal(requests, 0);
  assert.deepEqual(probe.services["dsh-web"].hint, {
    key: "probe.wrongTarget",
    params: { port: "3080" },
  });
});

it("probes the installation base_url instead of the default 3080 port", async () => {
  resetDshProbeCache();
  const ports = [];
  const fetches = [];
  const catalog = await probeDshCatalog({
    env: {},
    installations: [{
      id: "dsh-custom",
      org_id: "org",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web", base_url: "http://127.0.0.1:4080" },
      created_at: "2026-12-23T00:00:00.000Z",
      updated_at: "2026-12-23T00:00:00.000Z",
    }],
    inspectListener: async (port) => {
      ports.push(port);
      return "foreign";
    },
    probeCommand: async () => true,
    fetch: async (url) => {
      fetches.push(String(url));
      return new Response("", { status: 401 });
    },
  });
  assert.deepEqual(ports, [4080]);
  assert.deepEqual(fetches, []);
  assert.deepEqual(catalog.services["dsh-web"].hint, {
    key: "probe.wrongTarget",
    params: { port: "4080" },
  });
  resetDshProbeCache();
});

it("rechecks the listener before reusing an authenticated catalog cookie", async () => {
  resetDshProbeCache();
  let owner = "local";
  const requests = [];
  const options = {
    env: { REGENIC_DSH_TOKEN: "test-token" },
    inspectListener: async () => owner,
    probeCommand: async () => true,
    async fetch(url) {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path === "/connect") {
        return new Response(null, {
          status: 302,
          headers: { location: "./api/remote.mux", "set-cookie": "dsh-auth-test=peer; Path=/" },
        });
      }
      return Response.json({
        type: "server-response",
        rpcId: "catalog-probe",
        result: { ok: true, value: { items: [], hasMore: false } },
      });
    },
  };
  const first = await probeDshCatalog({ ...options, now: () => 1 });
  assert.equal(first.services["dsh-web"].ready, true);
  owner = "foreign";
  const next = await probeDshCatalog({ ...options, now: () => 30_001 });
  assert.equal(next.services["dsh-web"].hint.key, "probe.wrongTarget");
  assert.equal(next.services["dsh-token"].hint.key, "probe.wrongTarget");
  assert.deepEqual(requests, ["/connect", "/api/session/list"]);
  resetDshProbeCache();
});
