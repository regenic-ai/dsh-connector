#!/usr/bin/env node
// Check the minimum DSH release against npm and its deepseek-harness source tag.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/dsh-version.ts", import.meta.url), "utf8");
const floor = /DSH_CLI_VERSION = "([^"]+)"/.exec(source)?.[1];
if (!floor) {
  console.error("src/dsh-version.ts does not declare DSH_CLI_VERSION");
  process.exit(2);
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npmJson = (args) => JSON.parse(execFileSync(npm, ["view", ...args, "--json"], { encoding: "utf8" }));
const published = new Set(npmJson(["@deepseek-ai/dsh", "versions"]));
const tags = npmJson(["@deepseek-ai/dsh", "dist-tags"]);
const tagRef = (version) => `refs/tags/dsh-v${version}`;
const remote = execFileSync(
  "git",
  ["ls-remote", "--tags", "https://github.com/deepseek-ai/deepseek-harness.git", ...[floor, ...Object.values(tags)].map(tagRef)],
  { encoding: "utf8" },
);
const commitOf = (version) => remote.split("\n").find((line) => line.endsWith(`\t${tagRef(version)}`))?.split("\t")[0];
const newer = Object.values(tags).filter((version) => version !== floor && atLeast(version, floor));

console.log(`minimum ${floor}  npm ${published.has(floor) ? "published" : "missing"}  source ${commitOf(floor) ?? "missing"}`);
for (const [name, version] of Object.entries(tags)) {
  console.log(`${name.padEnd(7)} ${version}  ${atLeast(version, floor) ? "accepted" : "below minimum"}  source ${commitOf(version) ?? "missing"}`);
}
if (!published.has(floor)) {
  console.error(`@deepseek-ai/dsh@${floor} is not published on npm.`);
  process.exit(1);
}
if (!commitOf(floor)) {
  console.error(`No deepseek-harness tag dsh-v${floor}; the minimum cannot be checked against source.`);
  process.exit(1);
}
if (newer.length) {
  console.log(`Accepted newer releases: ${newer.join(", ")}. Diff their source tags against dsh-v${floor} for Remote Events changes.`);
}

function atLeast(version, minimum) {
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(value);
    return match && { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split(".") : [] };
  };
  const a = parse(version);
  const b = parse(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i];
  if (!a.pre.length || !b.pre.length) return !a.pre.length || Boolean(b.pre.length);
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === undefined) return false;
    if (y === undefined) return true;
    if (x === y) continue;
    const [xn, yn] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xn && yn) return Number(x) > Number(y);
    if (xn !== yn) return yn;
    return x > y;
  }
  return true;
}
