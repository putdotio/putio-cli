import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const platform = process.platform;
const extension = platform === "win32" ? ".exe" : "";
const binaryPath = join(process.cwd(), ".artifacts", "sea", `putio${extension}`);

if (!existsSync(binaryPath)) {
  throw new Error(
    `Expected SEA binary at ${binaryPath}. Run \`pnpm exec vp run build:sea\` first.`,
  );
}

const run = (args) =>
  execFileSync(binaryPath, args, {
    encoding: "utf8",
    stdio: "pipe",
  });

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

for (const command of ["version", "describe"]) {
  const result = JSON.parse(run([command]));
  assert.equal(result.binary, "putio");
  assert.equal(result.version, version);
}

JSON.parse(
  run(["transfers", "cancel", "--json", '{"ids":[12,18]}', "--dry-run", "--output", "json"]),
);
