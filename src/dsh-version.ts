/**
 * Oldest DSH release this connector speaks to, and the exact version it
 * installs. Its Remote Events contract was checked against the matching
 * deepseek-harness source tag; any newer DSH is accepted.
 * `npm run check:dsh-version` verifies the release and its source tag.
 */
export const DSH_CLI_VERSION = "0.3.0-rc.5";
export const DSH_CLI_PACKAGE = `@deepseek-ai/dsh@${DSH_CLI_VERSION}`;
/** Tag in github.com/deepseek-ai/deepseek-harness whose source matches DSH_CLI_VERSION. */
export const DSH_SOURCE_TAG = `dsh-v${DSH_CLI_VERSION}`;

/** Whether an installed `dsh --version` is DSH_CLI_VERSION or newer (SemVer precedence). */
export function dshVersionSupported(version: string): boolean {
  const found = parseSemver(version);
  const floor = parseSemver(DSH_CLI_VERSION);
  return Boolean(found && floor && compareSemver(found, floor) >= 0);
}

interface Semver {
  core: [number, number, number];
  pre: string[];
}

function parseSemver(version: string): Semver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim());
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

function compareSemver(a: Semver, b: Semver): number {
  for (let index = 0; index < 3; index++) {
    if (a.core[index] !== b.core[index]) return a.core[index] - b.core[index];
  }
  if (!a.pre.length || !b.pre.length) return (a.pre.length ? -1 : 0) + (b.pre.length ? 1 : 0);
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const left = a.pre[index];
    const right = b.pre[index];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return Number(left) - Number(right);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}
