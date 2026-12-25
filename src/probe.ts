import { inspectListener as inspectPort, localPort, type Listener } from "./dsh-listener";
import { spawn } from "node:child_process";
import {
  LOCAL_NETWORK_BLOCKED_HINT,
  LOCAL_PROXY_HINT,
  probeLocalCommand as probeCommandPresent,
  watchLocalFetchFailure,
  type ConnectorCatalogProbe,
  type ConnectorCatalogServiceState,
  type ConnectorInstallation,
  type CopyRef,
  type LocalServicePhase,
  type LocalNetworkKind,
  type TcpConnect,
} from "@regenic/connector-contract";
import { DshApiError } from "./dsh-cli-client";
import { DshWebRpcClient, type DshFetch } from "./dsh-rpc-client";
import { resolveEffectiveDshTransport } from "./plugin";
import { loopbackHttpUrl, resolveOperatorDshBaseUrl } from "./dsh-url";

const PROBE_TTL_MS = 20_000;
const PROBE_FAIL_TTL_MS = 2_000;
const PROBE_TIMEOUT_MS = 2_000;
export const DEFAULT_DSH_WEB_URL = "http://127.0.0.1:3080";

export const DSH_WEB_MISSING_HINT =
  "dsh must work in your terminal first. Then start dsh web --port 3080.";
export const DSH_WEB_DOWN_HINT = "Start dsh web --port 3080 first.";
export const DSH_WEB_READY_HINT = "dsh web is reachable.";
export const DSH_CLUSTER_DOWN_HINT =
  "Uses REGENIC_DSH_BASE_URL (cluster DNS, not a public URL)";
export const DSH_CLUSTER_READY_HINT = "Cluster DSH is reachable.";
export const DSH_CLI_MISSING_HINT = "dsh must work in your terminal.";
export const DSH_CLI_READY_HINT = "dsh is on PATH.";

/** Protocol this connector calls. Install this package, not a newer or older dsh. */
export const DSH_CLI_VERSION = "0.2.2-rc.5";
export const DSH_CLI_PACKAGE = `@deepseek-ai/dsh@${DSH_CLI_VERSION}`;
export const DSH_CLI_INSTALL_COMMAND = `npm install -g ${DSH_CLI_PACKAGE}`;

const DSH_WEB_PORT = 3080;
/** Same request DshWebRpcClient uses for an empty session/list page. */
const DSH_WEB_PROBE_BODY = JSON.stringify({
  type: "client-request",
  rpcId: "setup",
  method: "session/list",
  payload: { args: { _request: {} } },
});

/** HTTP success or an auth challenge alone cannot identify a local listener. */
export function dshWebStartCommand(port = DSH_WEB_PORT, timeoutSeconds = 2): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid dsh web port: ${port}`);
  }
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 30) {
    throw new Error(`invalid dsh web probe timeout: ${timeoutSeconds}`);
  }
  const url = `http://127.0.0.1:${port}/api/session/list`;
  return [
    `if code=$(curl -s -o /dev/null --noproxy '*' --max-time ${timeoutSeconds} -w '%{http_code}' -X POST -H 'content-type: application/json' --data '${DSH_WEB_PROBE_BODY}' ${url}); then status=0; else status=$?; fi`,
    `if [ "$code" = 200 ] || [ "$code" = 401 ]; then pid=$(lsof -nP -t -a -iTCP:${port} -sTCP:LISTEN 2>/dev/null | awk 'NF && !seen[$0]++' || true)`,
    `if printf '%s' "$pid" | grep -Eq '^[0-9]+$' && ps -ww -p "$pid" -o args= | grep -Eq '^([^ ]*/)?(node(js)? +)?(([^ ]*/)?dsh([.][cm]?js)?|([^ ]*/)?(@deepseek-ai/)?dsh/lib/bin\\.js) +web( |$)'; then printf '%s\\n' 'dsh web is already running on 127.0.0.1:${port}'`,
    `else printf '%s\\n' 'Port ${port} is in use. Check the listener and port forwarding before starting local dsh web.' >&2; exit 1; fi`,
    `elif [ "$status" -eq 7 ]; then dsh web --port ${port}`,
    `elif [ "$code" = 000 ]; then printf '%s\\n' 'Could not reach 127.0.0.1:${port}, so dsh web was not started.' >&2; exit 1`,
    `else printf '%s\\n' "127.0.0.1:${port} is in use (HTTP $code). Not starting another dsh web." >&2; exit 1; fi`,
  ].join("; ");
}

export const DSH_WEB_START_COMMAND = dshWebStartCommand();

export interface DshWebProbe {
  hosted: boolean;
  up: boolean;
  port?: number;
  wrong_target?: boolean;
  auth_required?: boolean;
  api_incompatible?: boolean;
  command_present: boolean;
  network_kind?: LocalNetworkKind;
}

let cache: { target: string; at: number; probe: DshWebProbe } | null = null;

export function dshWebCatalogHint(input: DshWebProbe): CopyRef {
  if (input.wrong_target) {
    return {
      key: "probe.wrongTarget",
      params: { port: String(input.port ?? DSH_WEB_PORT) },
    };
  }
  if (input.api_incompatible) {
    return input.hosted
      ? "probe.clusterIncompatible"
      : "probe.webIncompatible";
  }
  if (input.auth_required) {
    return input.hosted
      ? "probe.clusterUnauthorized"
      : "probe.webUnauthorized";
  }
  if (input.up) {
    return input.hosted ? "probe.clusterReady" : "probe.webReady";
  }
  if (input.network_kind === "proxy") {
    return { literal: LOCAL_PROXY_HINT };
  }
  if (input.network_kind === "blocked") {
    return { literal: LOCAL_NETWORK_BLOCKED_HINT };
  }
  if (input.hosted) {
    return "probe.clusterDown";
  }
  if (!input.command_present) {
    return "probe.webMissing";
  }
  if ((input.port ?? DSH_WEB_PORT) !== DSH_WEB_PORT) {
    return {
      key: "probe.webDownPort",
      params: { port: String(input.port) },
    };
  }
  return "probe.webDown";
}

export function dshCliCatalogHint(commandPresent: boolean): CopyRef {
  return commandPresent ? "probe.cliReady" : "probe.cliMissing";
}

export function dshCliVersionHint(version: string | undefined): CopyRef {
  if (!version) return "probe.cliMissing";
  return version === DSH_CLI_VERSION ? "probe.cliReady" : "probe.cliVersion";
}

export async function probeDshCatalog(options: {
  env?: NodeJS.ProcessEnv;
  installations?: readonly ConnectorInstallation[];
  fetch?: typeof fetch;
  probeCommand?: (command: string) => Promise<boolean>;
  probeVersion?: () => Promise<string | undefined>;
  inspectListener?: (port: number) => Promise<Listener>;
  now?: () => number;
  connect?: TcpConnect;
} = {}): Promise<ConnectorCatalogProbe> {
  const probe = await probeDshWeb(options);
  const cli = await resolveDshCli(probe, options);
  const services: ConnectorCatalogProbe["services"] = {
    "dsh-web": webService(probe, cli.version),
    "dsh-cli": {
      ready: cli.ready,
      hint: cli.hint,
      phase: cli.phase,
      ...(cli.phase === "outdated"
        ? {
            required_version: DSH_CLI_VERSION,
            ...(cli.version ? { found_version: cli.version } : {}),
          }
        : {}),
    },
  };
  services["dsh-token"] = probe.wrong_target
    ? { ready: false, hint: dshWebCatalogHint(probe) }
    : probe.auth_required
    ? {
        ready: false,
        hint: probe.hosted ? "probe.clusterUnauthorized" : "probe.webUnauthorized",
      }
    : { ready: true, hint: "probe.tokenUnused" };
  return { services };
}

export async function probeDshWeb(options: {
  env?: NodeJS.ProcessEnv;
  installations?: readonly ConnectorInstallation[];
  fetch?: typeof fetch;
  probeCommand?: (command: string) => Promise<boolean>;
  probeVersion?: () => Promise<string | undefined>;
  inspectListener?: (port: number) => Promise<Listener>;
  now?: () => number;
  connect?: TcpConnect;
} = {}): Promise<DshWebProbe> {
  const now = options.now?.() ?? Date.now();
  const ttl = cache?.probe.up ? PROBE_TTL_MS : PROBE_FAIL_TTL_MS;
  const target = dshProbeTargets(options.env ?? process.env, options.installations).join("|");
  if (cache && cache.target === target && now - cache.at < ttl) {
    return cache.probe;
  }
  const probe = await runDshWebProbe(options);
  cache = { target, at: now, probe };
  return probe;
}

export function resetDshProbeCache(): void {
  cache = null;
}

async function resolveDshCli(
  probe: DshWebProbe,
  options: {
    probeCommand?: (command: string) => Promise<boolean>;
    probeVersion?: () => Promise<string | undefined>;
  },
): Promise<{
  ready: boolean;
  hint: CopyRef;
  phase: LocalServicePhase;
  version?: string;
}> {
  if (probe.hosted) {
    return { ready: true, hint: dshCliCatalogHint(true), phase: "ready" };
  }
  if (options.probeVersion) {
    return cliFromVersion(await options.probeVersion());
  }
  if (options.probeCommand) {
    if (probe.up) return { ready: true, hint: dshCliCatalogHint(true), phase: "ready" };
    const present = await options.probeCommand("dsh");
    return {
      ready: present,
      hint: dshCliCatalogHint(present),
      phase: present ? "ready" : "missing",
    };
  }
  return cliFromVersion(await probeInstalledDshVersion());
}

function cliFromVersion(version: string | undefined): {
  ready: boolean;
  hint: CopyRef;
  phase: LocalServicePhase;
  version?: string;
} {
  const hint = dshCliVersionHint(version);
  if (!version || hint === "probe.cliMissing") {
    return { ready: false, hint, phase: "missing" };
  }
  if (hint === "probe.cliVersion") {
    return { ready: false, hint, phase: "outdated", version };
  }
  return { ready: true, hint, phase: "ready", version };
}

function webService(
  probe: DshWebProbe,
  foundVersion: string | undefined,
): ConnectorCatalogServiceState {
  const phase = webPhase(probe);
  const found = foundVersion && foundVersion !== DSH_CLI_VERSION ? foundVersion : undefined;
  return {
    ready: probe.up && probe.auth_required !== true && probe.api_incompatible !== true,
    hint: dshWebCatalogHint(probe),
    ...(phase ? { phase } : {}),
    ...(phase === "outdated"
      ? {
          required_version: DSH_CLI_VERSION,
          ...(found ? { found_version: found } : {}),
        }
      : {}),
  };
}

function webPhase(probe: DshWebProbe): LocalServicePhase | undefined {
  if (probe.wrong_target) return undefined;
  if (probe.api_incompatible) return "outdated";
  if (probe.auth_required) return "signed_out";
  if (probe.up) return "ready";
  if (!probe.hosted && !probe.command_present) return "missing";
  return undefined;
}

export async function probeInstalledDshVersion(
  command = "dsh",
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(undefined);
    }, PROBE_TIMEOUT_MS);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(undefined);
        return;
      }
      resolve(output.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/u)?.[0]);
    });
  });
}

async function runDshWebProbe(options: {
  env?: NodeJS.ProcessEnv;
  installations?: readonly ConnectorInstallation[];
  fetch?: typeof fetch;
  probeCommand?: (command: string) => Promise<boolean>;
  probeVersion?: () => Promise<string | undefined>;
  inspectListener?: (port: number) => Promise<Listener>;
  connect?: TcpConnect;
}): Promise<DshWebProbe> {
  const env = options.env ?? process.env;
  const hosted = Boolean(env.REGENIC_DSH_BASE_URL?.trim());
  const targets = dshProbeTargets(env, options.installations);
  let merged: DshWebProbe | undefined;
  for (const baseUrl of targets) {
    const reached = await probeLocalService(baseUrl, options.fetch ?? fetch, env, options.inspectListener);
    const networkKind = reached.up || reached.wrong_target || reached.api_incompatible
      ? "ok"
      : (
          await watchLocalFetchFailure({
            error: reached.error ?? new Error("fetch failed"),
            url: baseUrl,
            env,
            connect: options.connect,
          })
        ).kind;
    const commandPresent =
      hosted || reached.up
        ? true
        : await (options.probeCommand ?? probeLocalCommand)("dsh");
    const probe: DshWebProbe = {
      hosted,
      up: reached.up,
      port: localPort(baseUrl) ?? DSH_WEB_PORT,
      ...(reached.wrong_target ? { wrong_target: true } : {}),
      auth_required: reached.auth_required,
      command_present: commandPresent,
      api_incompatible: reached.api_incompatible,
      network_kind: networkKind,
    };
    merged = merged ? worseDshWebProbe(merged, probe) : probe;
  }
  return merged ?? {
    hosted,
    up: false,
    port: DSH_WEB_PORT,
    command_present: hosted || await (options.probeCommand ?? probeLocalCommand)("dsh"),
  };
}

function worseDshWebProbe(left: DshWebProbe, right: DshWebProbe): DshWebProbe {
  return dshWebProbeRank(right) > dshWebProbeRank(left) ? right : left;
}

function dshWebProbeRank(probe: DshWebProbe): number {
  if (probe.wrong_target) return 5;
  if (probe.api_incompatible) return 4;
  if (probe.auth_required) return 3;
  if (!probe.up) return 2;
  return 1;
}

export function dshWebProbeUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/session/list`;
}

function dshProbeUrl(env: NodeJS.ProcessEnv): string {
  const hosted = env.REGENIC_DSH_BASE_URL?.trim();
  if (hosted) {
    try {
      return resolveOperatorDshBaseUrl(env) ?? hosted;
    } catch {
      return hosted;
    }
  }
  return DEFAULT_DSH_WEB_URL;
}

function dshProbeTargets(
  env: NodeJS.ProcessEnv,
  installations: readonly ConnectorInstallation[] | undefined,
): string[] {
  if (env.REGENIC_DSH_BASE_URL?.trim()) {
    return [dshProbeUrl(env)];
  }
  const urls = new Set<string>();
  for (const installation of installations ?? []) {
    if (installation.status === "disabled") continue;
    if (resolveEffectiveDshTransport(installation.config, env) !== "web") continue;
    const configured =
      typeof installation.config.base_url === "string"
        ? installation.config.base_url
        : DEFAULT_DSH_WEB_URL;
    try {
      urls.add(loopbackHttpUrl(configured));
    } catch {
      urls.add(DEFAULT_DSH_WEB_URL);
    }
  }
  return urls.size > 0 ? [...urls] : [DEFAULT_DSH_WEB_URL];
}

const probeFetches = new WeakMap<typeof fetch, DshFetch>();

// Stable per fetchImpl so repeated probes share one DSH HTTP peer.
function probeFetch(fetchImpl: typeof fetch): DshFetch {
  let wrapped = probeFetches.get(fetchImpl);
  if (!wrapped) {
    wrapped = (url, init) =>
      fetchImpl(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    probeFetches.set(fetchImpl, wrapped);
  }
  return wrapped;
}

async function probeLocalService(
  baseUrl: string,
  fetchImpl: typeof fetch,
  env: NodeJS.ProcessEnv,
  inspectListener?: (port: number) => Promise<Listener>,
): Promise<{
  up: boolean;
  wrong_target?: boolean;
  auth_required?: boolean;
  api_incompatible?: boolean;
  error?: unknown;
}> {
  try {
    const token = env.REGENIC_DSH_TOKEN?.trim();
    const port = localPort(baseUrl);
    // A shared HTTP cookie can outlive the local process that issued it.
    // Check the listener even when the RPC client can skip /connect.
    if (port && await (inspectListener ?? inspectPort)(port) === "foreign") {
      return { up: false, wrong_target: true };
    }
    const fetch = probeFetch(fetchImpl);
    await new DshWebRpcClient({
      base_url: baseUrl,
      inspectListener,
      access_token: token,
      fetch,
      createId: () => "catalog-probe",
    }).sessionList();
    return { up: true };
  } catch (error) {
    if (error instanceof DshApiError && error.code === "wrong_target") {
      return { up: false, wrong_target: true };
    }
    if (error instanceof DshApiError && error.code === "unauthorized") {
      return { up: true, auth_required: true };
    }
    if (error instanceof DshApiError && error.code === "helper_outdated") {
      return { up: false, api_incompatible: true };
    }
    return { up: false, error };
  }
}

export async function probeLocalCommand(command: string): Promise<boolean> {
  return (await probeCommandPresent(command, { timeout_ms: PROBE_TIMEOUT_MS }))
    .ready;
}
