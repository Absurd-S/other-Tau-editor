import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(directory, "../../../../../..");
const require = createRequire(join(repository, "apps/mobile/package.json"));
const { build } = require("esbuild");
const physicalOnly = process.argv[2] === "--physical";
const negativeControls = process.argv[2] === "--negative-controls";
const historyOnly = process.argv[2] === "--history";
const partial = physicalOnly || negativeControls || historyOnly;
const args = process.argv.slice(partial ? 3 : 2).map(file => resolve(file));
assert.equal(
  args.length,
  partial ? 3 : 1,
  "Expected receiver root, or --physical/--history/--negative-controls source target output"
);
const output = join(
  physicalOnly ? dirname(args[2]) : partial ? args[2] : args[0],
  "independent-audit-tools"
);
mkdirSync(output, { recursive: true });
const support = join(output, "support.cjs");
await build({
  absWorkingDir: repository,
  entryPoints: [join(directory, "support.ts")],
  outfile: support,
  bundle: true,
  platform: "node",
  format: "cjs",
  logLevel: "error",
});
const { auditDeclarations } = createRequire(import.meta.url)(support);
const declarations = join(output, "declarations.json");
writeFileSync(declarations, JSON.stringify(auditDeclarations, null, 2) + "\n");
const command = historyOnly
  ? [join(directory, "history.cjs"), ...args, support]
  : physicalOnly
    ? [join(directory, "physical.py"), ...args, declarations]
    : negativeControls
      ? [join(directory, "negative_controls.py"), ...args, declarations]
      : [join(directory, "audit.py"), args[0], declarations, support];
const result = spawnSync(historyOnly ? process.execPath : "python3", command, {
  cwd: repository,
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  stdio: "inherit",
});
if (result.error) throw result.error;
assert.equal(result.signal, null, "Independent audit was interrupted");
process.exitCode = result.status ?? 1;
