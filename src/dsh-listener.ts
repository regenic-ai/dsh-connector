import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
export type Listener = "local" | "foreign" | "unknown";

export function isLocalDshCommand(command: string): boolean {
  // Match the executable or Node entry point, never an argument to ssh or an IDE.
  return /^(?:\S*\/)?(?:node(?:js)?\s+)?(?:\S*\/)?dsh(?:\.[cm]?js)?\s+web(?:\s|$)/.test(command.trim());
}

export function localPort(baseUrl: string): number | undefined {
  const url = new URL(baseUrl);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return undefined;
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

/** Best-effort local diagnosis. Do not log process arguments or return them to the UI. */
export async function inspectListener(port: number): Promise<Listener> {
  const options = { timeout: 1000, maxBuffer: 32768 };
  try {
    const { stdout } = await run("lsof", ["-nP", "-t", "-a", "-iTCP:" + port, "-sTCP:LISTEN"], options);
    const pid = stdout.trim();
    if (!/^\d+$/.test(pid)) return "unknown";
    const result = await run("ps", ["-ww", "-p", pid, "-o", "args="], options);
    if (isLocalDshCommand(result.stdout)) return "local";
    return /^(?:\S*\/)?(?:ssh|sshd|autossh|kubectl|socat|code|Code Helper|Code - Insiders)(?:\s|$)/.test(result.stdout.trim())
      ? "foreign" : "unknown";
  } catch {
    return "unknown";
  }
}
