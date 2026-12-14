// 仅使用本次生成的隔离材料。各阶段日志和门控结果留在 output 下。
import { spawnSync } from "node:child_process";
import {
  openSync,
  closeSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  statfsSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const root = fileURLToPath(new URL("../../", import.meta.url));
const native = join(root, "output/native");
const run = join(native, randomUUID());
mkdirSync(run, { recursive: true });
const desktop = join(root, "apps/desktop");
const seed = join(root, "output/replica-business/native-source");
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("TAU_"))
);
const browser = { TAU_BROWSER_CHANNEL: process.env.TAU_BROWSER_CHANNEL ?? "chrome" };
const mode = process.argv[2] ?? "all";
if (
  ![
    "all",
    "fixtures",
    "contracts",
    "pages",
    "matrix",
    "business",
    "soak",
    "attachments",
    "upgrade",
    "upgrade-contracts",
    "mixed",
    "latency",
    "sessions",
    "switches",
    "activation",
    "background",
    "baseline",
  ].includes(mode)
)
  throw new Error("Unknown validation suite");
const active = name => mode === "all" || mode === name;
function execute(label, cmd, args, env = {}, cwd = root) {
  const logfile = join(run, label + ".log");
  console.log(label, logfile);
  const log = openSync(logfile, "w");
  try {
    const result = spawnSync(cmd, args, {
      cwd,
      env: { ...clean, ...browser, ...env },
      stdio: ["ignore", log, log],
    });
    if (result.error || result.status !== 0)
      throw result.error ?? new Error(label + " failed, see " + logfile);
  } finally {
    closeSync(log);
  }
  return logfile;
}
function evaluate(label, names, env = {}, extra = []) {
  return execute(
    label,
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.eval.config.ts",
      "--maxWorkers=1",
      "--minWorkers=1",
      ...names.map(name => "src-electron/eval/replication/" + name + ".eval.test.ts"),
      ...extra,
    ],
    env,
    desktop
  );
}
const build = execute("build-native", process.execPath, [
  "apps/mobile/scripts/run-native-validation.mjs",
  "test",
  "--manifest-path",
  "apps/mobile/src-tauri/Cargo.toml",
  "--lib",
  "--no-run",
  "--message-format=json",
]);
const programs = readFileSync(build, "utf8")
  .split("\n")
  .filter(line => line.startsWith("{"))
  .map(line => JSON.parse(line))
  .filter(msg => msg.reason === "compiler-artifact" && msg.executable);
if (programs.length !== 1) throw new Error("Missing native validation host");
const executable = programs[0].executable;
if (active("upgrade-contracts") || active("contracts") || active("upgrade")) {
  evaluate("upgrade-contracts", ["schema", "additive-schema"]);
  evaluate("upgrade-desktop", ["registration"], {}, ["-t", "普通桌面开库沿原登记"]);
  execute("upgrade-native", executable, [
    "database::replica_upgrade::tests::",
    "database::replica_upgrade_unknown::tests::",
  ]);
}
if (active("contracts")) {
  evaluate("sync-catchup", ["realtime", "peer-watermark", "planning-continuation"]);
  execute(
    "content-preparation",
    "pnpm",
    ["exec", "vitest", "run", "--config", "vitest.config.ts", "content-preparation.test.ts"],
    {},
    join(root, "apps/mobile")
  );
  evaluate("contract", ["native-storage-contract", "native-storage-recovery"], {
    TAU_NATIVE_STORAGE_CONTRACT: "1",
    TAU_STORAGE_SWITCH: "1",
    TAU_NATIVE_STORAGE_RECOVERY: "1",
    TAU_STORAGE_BACKLOG: "1",
  });
}
if (active("fixtures")) {
  if (!existsSync(join(seed, "main.db")))
    evaluate("seed", ["native-storage-fixture"], { TAU_NATIVE_STORAGE_FIXTURE: "1" });
  evaluate(
    "resources",
    ["content-resources"],
    {
      TAU_REPLICA_BUSINESS_SOURCE: join(seed, "main.db"),
      TAU_REPLICA_RESOURCE_SOURCE: join(seed, "resources"),
      TAU_CONTENT_RESOURCE_HISTORY: "1",
      TAU_CONTENT_RESOURCE_COLD_STRESS: "1",
    },
    ["-t", "真实正文和托管附件"]
  );
  evaluate("history", ["mobile-history-preparation"], { TAU_MOBILE_HISTORY_PRESSURE: "1" });
  evaluate("input", ["mobile-resource-input"], { TAU_MOBILE_RESOURCE_INPUT_PRESSURE: "1" });
  evaluate("capture", ["native-capture"], { TAU_NATIVE_CAPTURE_PRESSURE: "1" });
  for (const size of [10, 100, 300, 1024, 2048]) {
    const file = execute("size-" + size, process.execPath, [
      "scripts/replication/native-storage-data.mjs",
      String(size),
    ]);
    const descriptor = JSON.parse(
      readFileSync(file, "utf8")
        .split("\n")
        .find(line => line.startsWith("{"))
    );
    writeFileSync(join(native, "size-" + size + ".json"), JSON.stringify(descriptor));
  }
}
if (mode === "baseline") {
  const TAU_STORAGE_BASELINE = process.env.TAU_STORAGE_BASELINE;
  if (!TAU_STORAGE_BASELINE) throw new Error("Specify a full baseline commit hash");
  evaluate("baseline-tasks", ["mobile-business-browser"], {
    TAU_STORAGE_BASELINE,
    TAU_MOBILE_BUSINESS_BROWSER: "1",
    TAU_STORAGE_LATENCY: "1",
  });
  const file = evaluate("baseline-worker", ["wasm-browser"], {
    TAU_STORAGE_BASELINE,
    TAU_WASM_FILE_PLANNING: "1",
  });
  const site = readFileSync(file, "utf8")
    .match(/\[wasm-file-planning\] (.+)/)?.[1]
    ?.trim();
  if (!site) throw new Error("Missing baseline Worker bundle");
  execute(
    "baseline-matrix",
    process.execPath,
    ["scripts/replication/benchmark-mobile-storage.mjs", resolve(site, "site"), executable],
    { TAU_STORAGE_SIZES: "10,100,300,1024,2048", TAU_STORAGE_MODES: "opfs", TAU_STORAGE_BASELINE }
  );
}
if (active("pages")) {
  for (const [backend, fault] of [
    ["opfs", ""],
    ["native", "security"],
  ]) {
    evaluate("pages-" + backend, ["mobile-page-planning"], {
      TAU_STORAGE_FAULT: fault,
      TAU_FACT_PAGE_BENCH: "1",
      TAU_FACT_RECEIPT: "1",
      TAU_PAGE_FIXTURE: executable,
    });
  }
}
if (active("business")) {
  for (const [backend, fault] of Object.entries({
    opfs: {},
    native: { TAU_STORAGE_FAULT: "security" },
  })) {
    evaluate("wasm-" + backend, ["wasm-browser"], {
      ...fault,
      TAU_WASM_FILE_PLANNING: "1",
      TAU_JOIN_CACHE_BROWSER: "1",
      TAU_WASM_BROWSER: "1",
      TAU_WASM_BROWSER_PRODUCTION: "1",
    });
    evaluate("candidate-" + backend, ["mobile-candidate-publication"], {
      ...fault,
      TAU_MOBILE_CANDIDATE_PUBLICATION: "1",
    });
    evaluate("tasks-" + backend, ["mobile-business-browser"], {
      ...fault,
      TAU_MOBILE_BUSINESS_BROWSER: "1",
      TAU_STORAGE_LATENCY: "1",
    });
    evaluate("body-" + backend, ["mobile-content-browser"], {
      ...fault,
      TAU_MOBILE_CONTENT_BROWSER: "1",
    });
  }
}
if (active("activation")) {
  for (const fault of ["", "security"]) {
    evaluate(fault ? "activate-native" : "activate-opfs", ["wasm-browser"], {
      TAU_STORAGE_FAULT: fault,
      TAU_WASM_BROWSER: "1",
      TAU_WASM_BROWSER_PRODUCTION: "1",
      TAU_STORAGE_ACTIVATION: "1",
    });
  }
}
if (active("switches"))
  evaluate("switches", ["mobile-business-browser"], {
    TAU_STORAGE_FAULT: "security",
    TAU_MOBILE_BUSINESS_BROWSER: "1",
    TAU_STORAGE_TWO_LIBRARIES: "1",
  });
if (active("sessions")) {
  for (const fault of ["", "security"]) {
    evaluate(fault ? "sessions-native" : "sessions-opfs", ["mobile-business-browser"], {
      TAU_STORAGE_FAULT: fault,
      TAU_MOBILE_BUSINESS_BROWSER: "1",
      TAU_STORAGE_SESSIONS: "1",
    });
  }
}
if (mode === "latency") {
  for (const fault of ["", "security"]) {
    evaluate(fault ? "native" : "opfs", ["mobile-business-browser"], {
      TAU_STORAGE_FAULT: fault,
      TAU_MOBILE_BUSINESS_BROWSER: "1",
      TAU_STORAGE_LATENCY: "1",
    });
  }
}
if (active("mixed")) {
  const native = { TAU_STORAGE_FAULT: "security" };
  evaluate("three-peers", ["mobile-business-browser"], {
    ...native,
    TAU_STORAGE_MIXED: "1",
    TAU_MOBILE_BUSINESS_BROWSER: "1",
  });
  evaluate("plugins", ["plugin-data-browser"], {
    ...native,
    TAU_PLUGIN_DATA_BROWSER: "1",
    TAU_STAGE3_BUSINESS_STRESS: "1",
    TAU_PLUGIN_TYPED_BROWSER: "1",
  });
  for (const kind of ["HISTORY", "RESOURCE"]) {
    evaluate(kind + "-gc", ["mobile-resource-browser"], {
      ...native,
      TAU_MOBILE_RESOURCE_BROWSER: "1",
      ["TAU_" + kind + "_GC_WORKER"]: "1",
    });
  }
}
if (active("upgrade")) {
  evaluate("legacy", ["mobile-business-browser"], {
    TAU_MOBILE_BUSINESS_BROWSER: "1",
    TAU_STORAGE_PLAN_ROWS: "600001",
  });
  const { file } = JSON.parse(readFileSync(join(native, "plan-600001.json"), "utf8"));
  evaluate("upgrade", ["mobile-full-upgrade"], {
    TAU_STORAGE_FAULT: "security",
    TAU_MOBILE_FULL_UPGRADE_DB: file,
  });
  evaluate("plan", ["mobile-full-business"], { TAU_FULL_BUSINESS_PLAN_BENCHMARK: file });
}
if (active("attachments")) {
  const space = statfsSync(root);
  if (space.bavail * space.bsize < 36 * 1024 ** 3)
    throw new Error("10 GiB attachment run needs space for both peers and chunks");
  evaluate("attachments", ["mobile-resource-files"], {
    TAU_REPLICA_RESOURCE_SOURCE: join(seed, "resources"),
    TAU_NATIVE_RESOURCE_EXECUTABLE: executable,
    TAU_STORAGE_ATTACHMENTS: "1",
    TAU_MOBILE_RESOURCE_CACHE: "1",
    TAU_MOBILE_RESOURCE_FILES_PRESSURE: "1",
  });
}
if (active("background")) {
  evaluate("attachment-latency", ["mobile-business-browser"], {
    TAU_STORAGE_FAULT: "security",
    TAU_MOBILE_BUSINESS_BROWSER: "1",
    TAU_STORAGE_LATENCY: "1",
    TAU_STORAGE_BACKGROUND: "1",
  });
}
if (active("soak"))
  evaluate("soak", ["mobile-content-browser"], {
    TAU_STORAGE_FAULT: "security",
    TAU_MOBILE_CONTENT_BROWSER: "1",
    TAU_STORAGE_SOAK: "1",
  });
if (active("matrix")) {
  const file = evaluate("file-worker", ["wasm-browser"], { TAU_WASM_FILE_PLANNING: "1" });
  const site = readFileSync(file, "utf8")
    .match(/\[wasm-file-planning\] (.+)/)?.[1]
    ?.trim();
  if (!site) throw new Error("Missing production Worker bundle");
  execute(
    "matrix",
    process.execPath,
    ["scripts/replication/benchmark-mobile-storage.mjs", resolve(site, "site"), executable],
    { TAU_STORAGE_SIZES: "10,100,300,1024" }
  );
  execute(
    "extreme",
    process.execPath,
    ["scripts/replication/benchmark-mobile-storage.mjs", resolve(site, "site"), executable],
    { TAU_STORAGE_SIZES: "2048", TAU_STORAGE_MODES: "native,auto,opfs" }
  );
}
