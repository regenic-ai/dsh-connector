import { accountReader } from "./dsh-account";
import { randomUUID } from "node:crypto";
import {
  CONNECTOR_PROTOCOL,
  ChannelDriverError,
  envCredentialsRef,
  readEnvCredential,
  requireConnectorStream,
  type ChannelDriver,
  type ConnectorHost,
  type ConnectorInstallation,
  type ConnectorStream,
  type ConversationThread,
  type DeliveryReceipt,
  type JsonValue,
  type NewConnectorInstallation,
  type PromptAnswer,
  type SyncSource,
} from "@regenic/connector-contract";
import { DshWebRpcClient, type DshFetch } from "./dsh-rpc-client";
import type { DshMuxOpen } from "./dsh-mux-socket";
import {
  dshApprovalOutcome,
  dshPromptStoreFor,
  dshQuestionAnswer,
  parseDshPromptId,
} from "./dsh-prompt-store";
import {
  dshMuxIsActive,
  dshSessionKey,
  dshSessionPlugin,
  dshSessionPluginConfigFromInstallation,
  dshStreamKey,
  resolveEffectiveDshTransport,
} from "./plugin";
import { dshLiveHubFor } from "./dsh-session-live";
import { loopbackHttpUrl, resolveOperatorDshBaseUrl } from "./dsh-url";
import { dshLocaleTables } from "./locales";
import { DSH_CLI_INSTALL_COMMAND, DSH_WEB_START_COMMAND, probeDshCatalog } from "./probe";
import {
  createDshSessionSyncSource,
  createDshWebSyncSource,
} from "./dsh-sync-source";

const bindings = new Map<string, {
  client: () => Promise<DshWebRpcClient>;
  observe: ReturnType<typeof accountReader>;
}>();
const sessionInstallations = new Map<string, Set<string>>();

/** Resolve the live installation credential for cancellation and read-only account checks. */
export function bindDshSessionCancel(
  installation: { id: string; config: Record<string, unknown>; credentials_ref?: string },
  host: Pick<ConnectorHost, "secrets">,
  env: NodeJS.ProcessEnv,
  fetch?: DshFetch,
): void {
  const client = async () => {
    const access_token = await dshAccessToken(installation, env, { secrets: host.secrets });
    return dshWebRpcClient(installation, env, { access_token, fetch });
  };
  bindings.set(installation.id, { client, observe: accountReader(client) });
  const pinned = configString(installation.config, "session_id");
  if (pinned) bindDshSessionInstallation(pinned, installation.id);
}

export function dropDshSessionCancel(installationId: string): void {
  bindings.delete(installationId);
  for (const [sessionId, installations] of sessionInstallations) {
    installations.delete(installationId);
    if (installations.size === 0) sessionInstallations.delete(sessionId);
  }
}

export async function cancelBoundDshSession(
  sessionId: string,
  installationId?: string,
): Promise<void> {
  const owners = [...(sessionInstallations.get(sessionId) ?? [])]
    .filter((installationId) => bindings.has(installationId));
  if (installationId) {
    const binding = bindings.get(installationId);
    if (!binding) throw new Error("DSH cancel is not bound to this live installation");
    await (await binding.client()).sessionCancel(sessionId);
    return;
  }
  if (owners.length === 0) {
    throw new Error("DSH cancel is not bound to a live installation");
  }
  if (owners.length !== 1) {
    throw new Error("DSH cancel is ambiguous across live installations");
  }
  await (await bindings.get(owners[0])!.client()).sessionCancel(sessionId);
}

function bindDshSessionInstallation(sessionId: string, installationId: string): void {
  const installations = sessionInstallations.get(sessionId) ?? new Set<string>();
  installations.add(installationId);
  sessionInstallations.set(sessionId, installations);
}

const walletField = {
  key: "platform_wallet", type: "string" as const, label: "field.wallet",
  required: false, default: "off",
  options: [{ value: "off", label: "option.wallet.off" }, { value: "on", label: "option.wallet.on" }],
};

export const dshSessionDriver: ChannelDriver = {
  connector_type: "dsh-session",
  source: "dsh",
  agent_source: true,
  connector_protocol: CONNECTOR_PROTOCOL,

  install(input): NewConnectorInstallation {
    const config = dshInstallConfig(input.config, input.id);
    return {
      id: input.id,
      org_id: input.org_id,
      connector_type: "dsh-session",
      status: "enabled",
      config,
      ...(config.transport === "web"
        ? { credentials_ref: envCredentialsRef("REGENIC_DSH_TOKEN") }
        : {}),
      created_at: input.now,
    };
  },

  matchesThread(installation, thread) {
    if (thread.source !== "dsh" || installation.status !== "enabled") {
      return false;
    }
    const pinned = configString(installation.config, "session_id");
    const mailbox = configString(installation.config, "mailbox");
    const transport = resolveEffectiveDshTransport(installation.config);
    if (pinned) {
      return pinned === thread.target;
    }
    if (transport === "cli") {
      return mailbox === thread.target;
    }
    return true;
  },

  ownsThread(installation, thread) {
    if (!this.matchesThread(installation, thread)) {
      return false;
    }
    const pinned = configString(installation.config, "session_id");
    if (pinned) {
      return pinned === thread.target;
    }
    const transport = resolveEffectiveDshTransport(installation.config);
    return (
      transport === "cli" &&
      configString(installation.config, "mailbox") === thread.target
    );
  },

  capabilities(installation) {
    if (installation.status !== "enabled") {
      return { sync: false, reply: false, create: false };
    }
    const transport = resolveEffectiveDshTransport(installation.config);
    const pinned = configString(installation.config, "session_id");
    if (transport === "cli") {
      return {
        sync: true,
        reply: true,
        create: false,
        await_reply: true,
        list_title: "prompt",
      };
    }
    return {
      sync: true,
      reply: true,
      create: !pinned,
      await_reply: true,
      list_title: "prompt",
      prompts: true,
    };
  },

  async observeConnection(installation) {
    const binding = bindings.get(installation.id);
    if (!binding || installation.config.platform_wallet !== "on" || !this.capabilities(installation).create) {
      return { authorization: "unknown" };
    }
    return binding.observe();
  },

  async startInstallation(installation, host) {
    bindDshSessionCancel(installation, host, process.env);
    if (!host.push || !host.livePush) {
      return;
    }
    host.livePush.start({
      installationId: installation.id,
      generation: installation.updated_at,
      listStreams: () => host.get("connectors").listStreams(installation.id),
      push: (batch) => host.push!(installation, batch),
      resumeCursor: (streamKey) =>
        host.ackedWatermark?.(installation, streamKey) ?? Promise.resolve(undefined),
      pressure: () => host.pushPressure?.() ?? "ok",
    });
  },

  async stopInstallation(installation, host) {
    dropDshSessionCancel(installation.id);
    host.livePush?.stop(installation.id);
  },

  async createThread(installation, host, env, options) {
    const access_token = await dshAccessToken(installation, env, {
      secrets: host.secrets,
    });
    const thread = await createDshConversation(installation, env, {
      cwd: options?.cwd,
      access_token,
    });
    bindDshSessionInstallation(thread.target, installation.id);
    return thread;
  },

  async resolveStreams(installation, host, env, options) {
    const transport = resolveEffectiveDshTransport(installation.config, env);
    if (transport === "cli") {
      return [await mountInstalled(host, installation, env)];
    }
    const pinned = configString(installation.config, "session_id");
    if (pinned) {
      return mountDshSessions(host, installation, env, [pinned]);
    }
    const sessionIds = [
      ...new Set(
        (options?.threads ?? [])
          .filter(
            (thread) =>
              thread.source === "dsh" && this.matchesThread(installation, thread),
          )
          .map((thread) => thread.target),
      ),
    ];
    if (sessionIds.length > 0) {
      return mountDshSessions(host, installation, env, sessionIds);
    }
    if (!options?.discover) {
      return [];
    }
    // bindSyncSource owns complete catalog discovery. Runtime streams stay
    // lazy so a 10k-session directory does not allocate 10k connectors and
    // egress adapters on the Core event loop.
    return host.get("connectors").listStreams(installation.id);
  },

  async bindSyncSource(installation, host, env): Promise<SyncSource> {
    const transport = resolveEffectiveDshTransport(installation.config, env);
    if (transport === "cli") {
      return createDshSessionSyncSource(
        dshSessionKey(installation.config, installation.id),
      );
    }
    const pinned = configString(installation.config, "session_id");
    if (pinned) {
      return createDshSessionSyncSource(pinned);
    }
    const access_token = await dshAccessToken(installation, env, {
      secrets: host.secrets,
    });
    return createDshWebSyncSource(
      dshWebRpcClient(installation, env, { access_token }),
    );
  },

  async resolveThreadStream(installation, thread, host, env) {
    const transport = resolveEffectiveDshTransport(installation.config, env);
    if (transport === "cli") {
      return mountInstalled(host, installation, env);
    }
    const streams = await mountDshSessions(host, installation, env, [thread.target]);
    return streams[0] ?? requireConnectorStream(
      host.get("connectors"),
      installation.id,
      dshStreamKey(thread.target),
    );
  },

  async bindEgress(installation, thread, host, env) {
    await this.resolveThreadStream(installation, thread, host, env);
    const egress = host.get("egress").get(
      installation.id,
      dshStreamKey(thread.target),
    );
    if (!egress) {
      throw new ChannelDriverError("send_failed", "DSH egress adapter failed to mount");
    }
    return egress;
  },

  outboundId(thread: ConversationThread, receipt: DeliveryReceipt) {
    return `${thread.target}:out:${receipt.rpc_id ?? randomUUID()}`;
  },

  waitThread(installation, thread, _host, env, onNotify) {
    if (resolveEffectiveDshTransport(installation.config, env) !== "web") {
      return undefined;
    }
    if (!dshMuxIsActive(installation.id)) {
      return undefined;
    }
    return dshLiveHubFor(installation.id).wait(thread.target, onNotify);
  },

  locales() {
    return dshLocaleTables;
  },

  installCatalog(input = {}) {
    const env = input.env ?? process.env;
    if (env.REGENIC_DSH_BASE_URL?.trim()) {
      return {
        form_version: 2 as const,
        title: "catalog.title",
        channel_label: "catalog.channelLabel",
        description: "catalog.descriptionHosted",
        credential_hint: "catalog.credentialHint",
        fields: [
          walletField,
          {
            key: "session_id",
            type: "string" as const,
            label: "field.sessionId",
            required: false,
            placeholder: "field.sessionId.placeholder",
          },
          {
            key: "token",
            type: "string" as const,
            label: "field.token",
            required: false,
            secret: true,
            placeholder: "field.token.placeholder",
          },
        ],
        prerequisites: [
          {
            kind: "local_service" as const,
            key: "dsh-web",
            label: "prereq.cluster",
            required: false,
            hint: "prereq.cluster.hint",
          },
          {
            kind: "local_service" as const,
            key: "dsh-token",
            label: "prereq.token",
            required: false,
            hint: "prereq.token.hint",
          },
        ],
        setup_steps: [
          {
            title: "setup.clusterUrl.title",
            body: "setup.clusterUrl.body",
          },
          {
            title: "setup.token.title",
            body: "setup.token.body",
            when_service: "dsh-token",
            when_phase: "signed_out" as const,
          },
          {
            title: "setup.allSessions.title",
          },
        ],
      };
    }
    return {
      form_version: 2 as const,
      title: "catalog.title",
      channel_label: "catalog.channelLabel",
      description: "catalog.description",
      credential_hint: "catalog.credentialHint",
      fields: [
        {
          key: "transport",
          type: "string" as const,
          label: "field.transport",
          required: true,
          default: "web",
          options: [
            { value: "web", label: "option.transport.web" },
            { value: "cli", label: "option.transport.cli" },
          ],
        },
        {
          key: "session_id",
          type: "string" as const,
          label: "field.sessionId",
          required: false,
          placeholder: "field.sessionId.placeholder",
          visible_when: { field: "transport", value: "web" },
        },
        {
          key: "token",
          type: "string" as const,
          label: "field.token",
          required: false,
          secret: true,
          placeholder: "field.token.placeholder",
        },
        { ...walletField, visible_when: { field: "transport", value: "web" } },
        {
          key: "base_url",
          type: "string" as const,
          label: "field.baseUrl",
          required: false,
          default: "http://127.0.0.1:3080",
          placeholder: "field.baseUrl.placeholder",
          visible_when: { field: "transport", value: "web" },
        },
        {
          key: "mailbox",
          type: "string" as const,
          label: "field.mailbox",
          required: false,
          placeholder: "field.mailbox.placeholder",
          visible_when: { field: "transport", value: "cli" },
        },
      ],
      prerequisites: [
        {
          kind: "local_service" as const,
          key: "dsh-web",
          label: "prereq.dshWeb",
          required: false,
          hint: "prereq.dshWeb.hint",
          visible_when: { field: "transport", value: "web" },
        },
        {
          kind: "local_service" as const,
          key: "dsh-cli",
          label: "prereq.dshCli",
          required: true,
          hint: "prereq.dshCli.hint",
          visible_when: { field: "transport", value: "cli" },
        },
        {
          kind: "local_service" as const,
          key: "dsh-token",
          label: "prereq.token",
          required: false,
          hint: "prereq.token.hint",
          visible_when: { field: "transport", value: "web" },
        },
      ],
      setup_steps: [
        {
          title: "setup.install.title",
          body: "setup.install.body",
          command: DSH_CLI_INSTALL_COMMAND,
          href: "https://www.npmjs.com/package/@deepseek-ai/dsh",
          when_service: "dsh-cli",
          when_phase: "missing" as const,
        },
        {
          title: "setup.update.title",
          body: "setup.update.body",
          command: DSH_CLI_INSTALL_COMMAND,
          href: "https://www.npmjs.com/package/@deepseek-ai/dsh",
          when_service: "dsh-cli",
          when_phase: "outdated" as const,
        },
        {
          title: "setup.update.title",
          body: "setup.update.body",
          command: DSH_CLI_INSTALL_COMMAND,
          href: "https://www.npmjs.com/package/@deepseek-ai/dsh",
          when_service: "dsh-web",
          when_phase: "outdated" as const,
          visible_when: { field: "transport", value: "web" },
        },
        {
          title: "setup.web.title",
          body: "setup.web.body",
          command: DSH_WEB_START_COMMAND,
          when_service: "dsh-web",
          visible_when: { field: "transport", value: "web" },
        },
        {
          title: "setup.token.title",
          body: "setup.token.body",
          when_service: "dsh-token",
          when_phase: "signed_out" as const,
          visible_when: { field: "transport", value: "web" },
        },
        {
          title: "setup.allSessions.title",
          visible_when: { field: "transport", value: "web" },
        },
        {
          title: "setup.mailbox.title",
          body: "setup.mailbox.body",
          visible_when: { field: "transport", value: "cli" },
        },
      ],
    };
  },

  presentInstall(installation, input = {}) {
    const env = input.env ?? process.env;
    const hosted = Boolean(env.REGENIC_DSH_BASE_URL?.trim());
    const transport = hosted
      ? "web"
      : resolveEffectiveDshTransport(installation.config, env);
    if (transport === "cli") {
      const mailbox = configString(installation.config, "mailbox");
      return {
        label: { literal: mailbox ?? installation.id },
        detail: { literal: "cli" },
      };
    }
    const sessionId = configString(installation.config, "session_id");
    return {
      label: sessionId ? { literal: sessionId } : "present.allSessions",
      detail: transport === "web" || hosted ? { literal: "web" } : null,
    };
  },

  async probeCatalog({ env, installations }) {
    return probeDshCatalog({ env, installations });
  },

  promptSnapshot(installation, thread) {
    return this.capabilities(installation).prompts
      ? dshPromptStoreFor(installation.id).snapshot(thread.target)
      : undefined;
  },

  async listPrompts(installation, thread) {
    if (!this.capabilities(installation).prompts) {
      return [];
    }
    return dshPromptStoreFor(installation.id).list(thread.target);
  },

  async answerPrompt(installation, thread, answer, host, env) {
    const access_token = await dshAccessToken(installation, env, {
      secrets: host.secrets,
    });
    return answerDshPrompt(installation, thread, answer, env, {
      access_token,
    });
  },

  surfaceGeneration(installation) {
    if (!this.capabilities(installation).prompts) {
      return "";
    }
    return `dsh:${installation.id}:${dshPromptStoreFor(installation.id).generation()}`;
  },
};

/** Test and host overrides for the DSH web transport. */
export interface DshClientExtras {
  fetch?: DshFetch;
  mux_open?: DshMuxOpen;
  access_token?: string;
}

export async function answerDshPrompt(
  installation: { id: string; config: Record<string, unknown> },
  thread: ConversationThread,
  answer: PromptAnswer,
  env: NodeJS.ProcessEnv,
  extras: DshClientExtras = {},
): Promise<{ accepted: boolean }> {
  const parsed = parseDshPromptId(answer.prompt_id);
  if (!parsed) {
    throw new ChannelDriverError("invalid_config", "DSH prompt_id is invalid");
  }
  const store = dshPromptStoreFor(installation.id);
  const open = store.find(thread.target, answer.prompt_id);
  if (!open) {
    throw promptExpired();
  }
  if (open.questions.some((question) => question.read_only === true || !question.id)) {
    throw new ChannelDriverError(
      "invalid_config",
      "This question cannot be answered because a required item has no reply id",
    );
  }
  if (parsed.kind === "continued") {
    const accepted = await dshWebRpcClient(installation, env, extras).answerQuestion({
      sessionId: thread.target,
      callId: parsed.callId,
      answer: dshQuestionAnswer(answer),
    });
    store.remove(thread.target, answer.prompt_id);
    if (!accepted) throw promptExpired();
    return { accepted: true };
  }
  const respond = store.responder();
  if (!respond) {
    throw new ChannelDriverError(
      "send_failed",
      "DSH is reconnecting; the answer was not sent. Try again in a moment.",
    );
  }
  await respond(
    parsed.eventId,
    parsed.kind === "approval" ? dshApprovalOutcome(answer) : dshQuestionAnswer(answer),
  );
  store.remove(thread.target, answer.prompt_id);
  return { accepted: true };
}

function promptExpired(): ChannelDriverError {
  return new ChannelDriverError(
    "send_failed",
    "This DSH question is no longer pending; the answer was not accepted",
    "prompt_expired",
  );
}

function dshAccessToken(
  installation: { id: string; credentials_ref?: string },
  env: NodeJS.ProcessEnv,
  extras: {
    access_token?: string;
    secrets?: ConnectorHost["secrets"];
  } = {},
): Promise<string | undefined> {
  if (extras.access_token) {
    return Promise.resolve(extras.access_token);
  }
  return (async () =>
    (await extras.secrets?.read("dsh-session", installation.id, "token")) ??
    readEnvCredential(installation.credentials_ref, env, "REGENIC_DSH_TOKEN"))();
}

export async function mountDshSessions(
  host: ConnectorHost,
  installation: {
    id: string;
    org_id: string;
    config: Record<string, unknown>;
    credentials_ref?: string;
  },
  env: NodeJS.ProcessEnv,
  sessionIds: string[],
  extras: DshClientExtras = {},
): Promise<ConnectorStream[]> {
  if (sessionIds.length === 0) {
    return [];
  }
  const registry = host.get("connectors");
  const existing = new Set(
    registry.listStreams(installation.id).map((stream) => stream.stream_key),
  );
  const missing = sessionIds.filter(
    (sessionId) => !existing.has(dshStreamKey(sessionId)),
  );
  if (missing.length > 0) {
    const pluginConfig = dshSessionPluginConfigFromInstallation(installation, {
      env,
      access_token: await dshAccessToken(installation, env, {
        ...extras,
        secrets: host.secrets,
      }),
      fetch: extras.fetch,
      mux_open: extras.mux_open,
    });
    if (pluginConfig.transport === "web" && !pluginConfig.base_url) {
      pluginConfig.base_url = resolveDshWebBaseUrl(installation, env);
    }
    await host.plugin(dshSessionPlugin, {
      ...pluginConfig,
      session_ids: missing,
    });
  }
  const wanted = new Set(sessionIds.map((sessionId) => dshStreamKey(sessionId)));
  const streams = registry
    .listStreams(installation.id)
    .filter((stream) => wanted.has(stream.stream_key));
  const mounted = new Set(streams.map((stream) => stream.stream_key));
  for (const sessionId of sessionIds) {
    if (mounted.has(dshStreamKey(sessionId))) bindDshSessionInstallation(sessionId, installation.id);
  }
  return streams;
}

async function mountInstalled(
  host: ConnectorHost,
  installation: ConnectorInstallation,
  env: NodeJS.ProcessEnv,
): Promise<ConnectorStream> {
  const sessionId = dshSessionKey(installation.config, installation.id);
  const streams = await mountDshSessions(host, installation, env, [sessionId]);
  return (
    streams[0] ??
    requireConnectorStream(
      host.get("connectors"),
      installation.id,
      dshStreamKey(sessionId),
    )
  );
}

export async function createDshConversation(
  installation: ConnectorInstallation,
  env: NodeJS.ProcessEnv,
  extras: DshClientExtras & { cwd?: string } = {},
): Promise<ConversationThread> {
  if (!dshSessionDriver.capabilities(installation).create) {
    throw new ChannelDriverError(
      "unsupported_channel",
      "This DSH installation cannot create a conversation",
    );
  }
  const created = await dshWebRpcClient(installation, env, extras).sessionCreate(
    extras.cwd ? { cwd: extras.cwd } : {},
  );
  return { source: "dsh", target: created.sessionId };
}

export function dshWebRpcClient(
  installation: { config: Record<string, unknown>; credentials_ref?: string },
  env: NodeJS.ProcessEnv,
  extras: DshClientExtras = {},
): DshWebRpcClient {
  return new DshWebRpcClient({
    base_url: resolveDshWebBaseUrl(installation, env),
    access_token:
      extras.access_token ??
      readEnvCredential(
        installation.credentials_ref,
        env,
        "REGENIC_DSH_TOKEN",
      ),
    fetch: extras.fetch,
    openSocket: extras.mux_open,
  });
}

function resolveDshWebBaseUrl(
  installation: { config: Record<string, unknown> },
  env: NodeJS.ProcessEnv,
): string {
  return (
    resolveOperatorDshBaseUrl(env)
    ?? loopbackHttpUrl(
      configString(installation.config, "base_url") ?? "http://127.0.0.1:3080",
    )
  );
}

function dshInstallConfig(
  input: Record<string, unknown>,
  id: string,
): Record<string, JsonValue> {
  const requested = configString(input, "transport") ?? "web";
  if (requested !== "web" && requested !== "cli") {
    throw new ChannelDriverError("invalid_config", "DSH transport must be web or cli");
  }
  const operatorUrl = resolveOperatorDshBaseUrl();
  if (operatorUrl) {
    const config: Record<string, JsonValue> = { transport: "web" };
    if (input.platform_wallet === "on") config.platform_wallet = "on";
    const sessionId = configString(input, "session_id");
    if (sessionId) {
      config.session_id = sessionId;
    }
    const token = configString(input, "token");
    if (token) {
      config.token = token;
    }
    return config;
  }
  if (requested === "web") {
    const config: Record<string, JsonValue> = {
      transport: requested,
      base_url: loopbackHttpUrl(
        configString(input, "base_url") ?? "http://127.0.0.1:3080",
      ),
    };
    if (input.platform_wallet === "on") config.platform_wallet = "on";
    const sessionId = configString(input, "session_id");
    if (sessionId) {
      config.session_id = sessionId;
    }
    const token = configString(input, "token");
    if (token) {
      config.token = token;
    }
    return config;
  }
  return {
    transport: requested,
    mailbox: configString(input, "mailbox") ?? id,
  };
}

function configString(
  config: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = config[name];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
