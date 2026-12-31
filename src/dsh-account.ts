import type { ConnectionObservation } from "@regenic/connector-contract";
import { DshApiError } from "./dsh-cli-client";
import { DshThrottleError, type DshWebRpcClient } from "./dsh-rpc-client";

const unknown: ConnectionObservation = { authorization: "unknown" };

// Keep decimal amounts in their original currencies. The platform accepts
// either a funded purchased wallet or a funded bonus wallet.
function wallets(result: unknown): ConnectionObservation {
  if (!result || typeof result !== "object" || !("status" in result) || result.status !== "ready" ||
      !("value" in result) || !Array.isArray(result.value) ||
      !("bonusWallets" in result) || !Array.isArray(result.bonusWallets)) return unknown;
  const quotas: NonNullable<ConnectionObservation["quotas"]> = [];
  let funded = 0;
  for (const [kind, rows] of [["purchased", result.value], ["bonus", result.bonusWallets]] as const) {
    for (const row of rows) {
      const amount = row?.balance;
      if ((row?.currency !== "CNY" && row?.currency !== "USD") || typeof amount !== "string" ||
          amount.length > 80 || !/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(amount)) return unknown;
      if (!amount.startsWith("-") && /[1-9]/.test(amount.split(/e/i)[0])) funded++;
      quotas.push({ kind, remaining_decimal: amount, unit: row.currency, unlimited: false });
    }
  }
  quotas.unshift({ kind: "platform_credit", scope: "agent_start", unit: "funded_wallets",
    remaining: funded, unlimited: false });
  return { authorization: "authenticated", quotas };
}

/** One reader per active installation. Reading a balance must never create a session. */
export function accountReader(client: () => Promise<DshWebRpcClient>) {
  let retryAt = 0;
  return async (): Promise<ConnectionObservation> => {
    if (retryAt > Date.now()) return { ...unknown, agent_retry_at: new Date(retryAt).toISOString() };
    try {
      const rpc = await client();
      const result = await rpc.accountBalance();
      // A null result can also mean that a grant changed during the request.
      if (result === null && await rpc.signedOut()) return { authorization: "unauthenticated" };
      return wallets(result);
    } catch (error) {
      if (error instanceof DshThrottleError) {
        retryAt = Date.now() + (error.agent_start_failure.retry_after_ms ?? 5000);
        return { ...unknown, agent_retry_at: new Date(retryAt).toISOString() };
      }
      if (error instanceof DshApiError && error.code === "unauthorized") return { authorization: "unauthenticated" };
      return unknown;
    }
  };
}
