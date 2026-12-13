import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(directory, "../../../../../..");
const require = createRequire(join(repository, "apps/mobile/package.json"));
const { build } = require("esbuild");
const physicalPrepared = process.argv[2] === "--physical-prepared";
const physicalOnly = process.argv[2] === "--physical" || physicalPrepared;
const negativeControls = process.argv[2] === "--negative-controls";
const localScopeControls = process.argv[2] === "--local-scope-controls";
const constructedReceiver = process.argv[2] === "--constructed-receiver";
const historyConstructed = process.argv[2] === "--history-constructed";
const historyScoped = process.argv[2] === "--history-scoped" || historyConstructed;
const historyOnly = process.argv[2] === "--history" || historyScoped;
const nativeMode = ["--native-history", "--native-resources", "--typed-plugin"].includes(
  process.argv[2]
);
const typedPlugin = process.argv[2] === "--typed-plugin";
const legacyMetadata = process.argv[2] === "--legacy-metadata";
const metadataOnly = process.argv[2] === "--metadata";
const constructedBusiness = process.argv[2] === "--constructed-business";
const fullBusiness = process.argv[2] === "--full-business" || constructedBusiness;
const phoneCapacity = process.argv[2] === "--phone-capacity";
const pluginSdk = process.argv[2] === "--plugin-sdk";
const chatSession = process.argv[2] === "--chat-session";
const partial =
  physicalOnly ||
  negativeControls ||
  localScopeControls ||
  historyOnly ||
  legacyMetadata ||
  metadataOnly;
const args = process.argv
  .slice(
    partial ||
      nativeMode ||
      fullBusiness ||
      phoneCapacity ||
      pluginSdk ||
      chatSession ||
      constructedReceiver
      ? 3
      : 2
  )
  .map(file => resolve(file));
assert.equal(
  args.length,
  physicalPrepared || historyScoped ? 4 : partial ? 3 : 1,
  "Expected receiver root or --constructed-receiver root; --physical/--history/--negative-controls/--local-scope-controls/--legacy-metadata/--metadata source target output; --physical-prepared source target output preparation-manifest; --history-scoped/--history-constructed source target output physical-proof; --native-history/--native-resources/--typed-plugin/--full-business/--constructed-business/--phone-capacity/--plugin-sdk/--chat-session output"
);
const output = join(
  physicalOnly || legacyMetadata || metadataOnly ? dirname(args[2]) : partial ? args[2] : args[0],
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
const { auditDeclarations, compileReplicationProfile, decodeReplicaProfileMaterial } =
  createRequire(import.meta.url)(support);
const materials = {
  ...auditDeclarations,
  profiles: {},
  localScopeDecoder: {
    node: process.execPath,
    script: join(directory, "local-scope.cjs"),
    support,
  },
};
const source = chatSession
  ? JSON.parse(readFileSync(join(args[0], "summary.json"), "utf8")).native
  : fullBusiness || typedPlugin
    ? join(args[0], "final-native.db")
    : physicalOnly || negativeControls || localScopeControls
      ? args[0]
      : !partial && !nativeMode && !chatSession
        ? JSON.parse(readFileSync(join(args[0], "summary.json"), "utf8")).source
        : undefined;
if (source) {
  const Database = createRequire(join(repository, "apps/desktop/package.json"))("better-sqlite3");
  const db = new Database(source, { readonly: true, fileMustExist: true });
  try {
    db.pragma("query_only=ON");
    const { profile_hash: hash } = db.prepare("SELECT profile_hash FROM replica_state").get();
    if (!db.prepare("SELECT 1 FROM schema_meta WHERE key=?").get(`replica:profile:${hash}`)) {
      const definition = db
        .prepare("SELECT value FROM schema_meta WHERE key=?")
        .pluck()
        .get(`replica:definition:${hash}`);
      const compiled = db
        .prepare("SELECT value FROM schema_meta WHERE key=?")
        .pluck()
        .get(`replica:compiled:${hash}`);
      if (definition !== undefined) {
        assert.equal(typeof definition, "string");
        assert(Buffer.byteLength(definition) <= 64 * 1024 * 1024);
        const input = JSON.parse(definition);
        assert.equal(input.version, 1);
        assert.deepEqual(Object.keys(input).sort(), ["catalog", "policies", "version"]);
        const profile = await compileReplicationProfile(
          input.catalog,
          input.policies,
          async bytes => createHash("sha256").update(bytes).digest("hex")
        );
        assert.equal(
          profile.hash,
          hash,
          "Stored profile definition differs from the active fingerprint"
        );
        materials.profiles[hash] = profile;
      } else {
        const announced = db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_schema_versions'"
          )
          .get()
          ? db
              .prepare("SELECT material FROM replica_schema_versions WHERE profile_hash=?")
              .pluck()
              .get(hash)
          : undefined;
        const witness = typeof compiled === "string" ? Buffer.from(compiled) : announced;
        assert(Buffer.isBuffer(witness), "Independent audit requires the stored profile witness");
        materials.profiles[hash] = decodeReplicaProfileMaterial(witness, hash);
      }
    }
  } finally {
    db.close();
  }
}
const declarations = join(output, "declarations.json");
writeFileSync(declarations, JSON.stringify(materials, null, 2) + "\n");
const command = chatSession
  ? [join(directory, "chat-session.py"), args[0], declarations]
  : fullBusiness
    ? [
        join(directory, "full-business.cjs"),
        args[0],
        declarations,
        support,
        ...(constructedBusiness ? ["--constructed-library"] : []),
      ]
    : phoneCapacity
      ? [join(directory, "phone-capacity.py"), args[0], declarations, support]
      : pluginSdk
        ? [join(directory, "plugin-sdk.py"), args[0], declarations, support]
        : nativeMode
          ? [join(directory, "native-input.cjs"), process.argv[2], ...args, support]
          : metadataOnly
            ? [join(directory, "metadata-audit.cjs"), ...args]
            : legacyMetadata
              ? [join(directory, "legacy_metadata.py"), ...args]
              : historyOnly
                ? [
                    join(directory, "history.cjs"),
                    ...args.slice(0, 3),
                    support,
                    ...(historyScoped
                      ? [
                          "--scope-proof",
                          args[3],
                          ...(historyConstructed ? ["--constructed-library"] : []),
                        ]
                      : []),
                  ]
                : physicalOnly
                  ? [
                      join(directory, "physical.py"),
                      ...args.slice(0, 3),
                      declarations,
                      ...(physicalPrepared ? ["--preparation", args[3]] : []),
                    ]
                  : negativeControls || localScopeControls
                    ? [
                        join(directory, "negative_controls.py"),
                        ...args,
                        declarations,
                        ...(localScopeControls ? ["--local-scope"] : []),
                      ]
                    : [
                        join(directory, "audit.py"),
                        args[0],
                        declarations,
                        support,
                        ...(constructedReceiver ? ["--constructed-library"] : []),
                      ];
const result = spawnSync(
  historyOnly || nativeMode || fullBusiness || metadataOnly ? process.execPath : "python3",
  command,
  {
    cwd: repository,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", TAU_AUDIT_SUPPORT: support },
    stdio: "inherit",
  }
);
if (result.error) throw result.error;
assert.equal(result.signal, null, "Independent audit was interrupted");
process.exitCode = result.status ?? 1;
if (typedPlugin && result.status === 0) {
  const physical = spawnSync(
    "python3",
    [
      join(directory, "physical.py"),
      join(args[0], "final-native.db"),
      join(args[0], "desktop.db"),
      join(args[0], "independent-typed-plugin-physical-audit.json"),
      declarations,
    ],
    { cwd: repository, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, stdio: "inherit" }
  );
  if (physical.error) throw physical.error;
  assert.equal(physical.signal, null, "Typed plugin physical audit was interrupted");
  process.exitCode = physical.status ?? 1;
}
