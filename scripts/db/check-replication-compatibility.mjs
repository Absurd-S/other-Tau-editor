import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(join(root, "apps/desktop/package.json"));
const { build } = require("esbuild");
const Database = require("better-sqlite3");
const directory = mkdtempSync(join(tmpdir(), "tau-replica-schema-"));
const schema = join(root, "packages/db-schema/schema");
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const database = new Database(":memory:");
try {
  const file = join(directory, "compiler.cjs");
  await build({
    entryPoints: [join(root, "scripts/db/replication-schema.ts")],
    outfile: file,
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  const { compile, assertReplicaProtocolEpoch, replicaReadProtocolEpochs } = require(file);
  database.defaultSafeIntegers();
  database.exec(readFileSync(join(schema, "main-replica.sql"), "utf8"));
  const compiled = await compile(database);
  const profile = { version: compiled.version, hash: compiled.hash, tables: compiled.tables };
  const { protocolEpoch, compatibleReadEpochs } = readJson(
    join(schema, "replication-version.json")
  );
  replicaReadProtocolEpochs(protocolEpoch, compatibleReadEpochs);
  const schemaRevision = readJson(join(schema, "main-version.json"));
  const current = { protocolEpoch, schemaRevision, profile };
  const baselineFile = join(schema, "replication-baseline.json");
  const baseline =
    process.argv.includes("--baseline") && !existsSync(baselineFile)
      ? current
      : readJson(baselineFile);
  const result = assertReplicaProtocolEpoch(baseline, current);
  // 已登记资料库只能按严格递增的主库版本追加同步规则。
  if (
    schemaRevision < baseline.schemaRevision ||
    (schemaRevision === baseline.schemaRevision && profile.hash !== baseline.profile.hash)
  )
    throw new Error(
      `REPLICA_SCHEMA_REVISION_REQUIRED: 同步规则版本冲突，请将 main-version.json 提升至大于 ${baseline.schemaRevision} 的整数`
    );
  if (process.argv.includes("--baseline"))
    writeFileSync(baselineFile, JSON.stringify(current) + "\n");
  console.log(
    `[replica-compatibility] ${result.kind} protocolEpoch=${protocolEpoch} ${compiled.hash}`
  );
} finally {
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
