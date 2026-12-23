import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
export type Listener = "local" | "foreign" | "unknown";

const LOCAL_DSH_COMMAND =
  /^(?:\S*[\/\\])?(?:node(?:js)?(?:\.exe)?\s+)?(?:(?:\S*[\/\\])?dsh(?:\.[cm]?js)?|(?:\S*[\/\\])?(?:@deepseek-ai[\/\\])?dsh[\/\\]lib[\/\\]bin\.js)\s+web(?:\s|$)/i;

export function isLocalDshCommand(command: string): boolean {
  // Match the executable or Node entry point, never an argument to ssh or an IDE.
  // npm installs expose `dsh`, while a resolved launch runs `@deepseek-ai/dsh/lib/bin.js`.
  return LOCAL_DSH_COMMAND.test(command.trim());
}

function listenerKind(command: string): Listener {
  if (isLocalDshCommand(command)) return "local";
  return /^(?:\S*[\/\\])?(?:ssh|sshd|autossh|kubectl|socat|code|Code Helper|Code - Insiders)(?:\s|$)/.test(command.trim())
    ? "foreign"
    : "unknown";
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
    const pids = [...new Set(stdout.trim().split(/\s+/).filter(Boolean))];
    if (pids.length === 0 || pids.some((pid) => !/^\d+$/.test(pid))) return "unknown";
    const kinds = await Promise.all(pids.map(async (pid) => {
      const result = await run("ps", ["-ww", "-p", pid, "-o", "args="], options);
      return listenerKind(result.stdout);
    }));
    if (kinds.every((kind) => kind === "local")) return "local";
    if (kinds.some((kind) => kind === "foreign")) return "foreign";
    return "unknown";
  } catch {
    return "unknown";
  }
}
