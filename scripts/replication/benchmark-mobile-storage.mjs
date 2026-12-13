import { createRequire } from "node:module";
import { createServer } from "node:http";
import {
  createReadStream,
  readFileSync,
  appendFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  realpathSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, extname, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { platform, arch, release, totalmem } from "node:os";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = join(root, "output/replica-business");
const data = join(root, "output/native");
const desktop = createRequire(join(root, "apps/desktop/package.json"));
const { chromium } = desktop("@playwright/test");
const directory = join(output, "storage-benchmark", randomUUID());
mkdirSync(directory, { recursive: true });
function isolated(path) {
  const resolved = realpathSync(path);
  if (relative(realpathSync(output), resolved).startsWith(".."))
    throw new Error("Only isolated validation outputs are allowed");
  return resolved;
}
const site = isolated(process.argv[2]);
const exe = realpathSync(process.argv[3]);
if (!exe.startsWith(realpathSync(join(root, "apps/mobile/src-tauri/target")) + "/"))
  throw new Error("Expected test executable");
const scope = {
  database: "library",
  configuration: {
    sourceId: "fixture",
    generation: "generation",
    epoch: "fixture",
    actor: "files",
    profileHash: "0".repeat(64),
    tables: ["todo_item"],
  },
};
const native = spawn(
  exe,
  [
    "database::capture::tests::native_capture_ports",
    "--include-ignored",
    "--nocapture",
    "--test-threads=1",
  ],
  {
    env: { ...process.env, TAU_NATIVE_CAPTURE_DB: join(directory, "isolated.db") },
    stdio: ["pipe", "pipe", "inherit"],
  }
);
const lines = createInterface({ input: native.stdout })[Symbol.asyncIterator]();
async function command(input) {
  native.stdin.write(JSON.stringify(input) + "\n");
  for (;;) {
    const { done, value } = await lines.next();
    if (done) throw new Error("Validation host closed");
    const index = value.indexOf("TAU_NATIVE_CAPTURE_REPLY:");
    if (index === -1) continue;
    const reply = JSON.parse(value.slice(index + "TAU_NATIVE_CAPTURE_REPLY:".length));
    if (reply.error) throw new Error(reply.error);
    return reply.ok;
  }
}
const browser = await chromium.launch({
  channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
  headless: true,
});
const record = row => appendFileSync(join(directory, "samples.jsonl"), JSON.stringify(row) + "\n");
console.log(directory);
try {
  const port = await command({ action: "storageServer" });
  const system = {
    baseline: process.env.TAU_STORAGE_BASELINE,
    platform: platform(),
    arch: arch(),
    release: release(),
    node: process.version,
    memory: totalmem(),
    chrome: browser.version(),
    head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  };
  record({ system });
  const sizes = (process.env.TAU_STORAGE_SIZES ?? "10,100,300,1024,2048").split(",").map(Number);
  const repeats = Number(process.env.TAU_STORAGE_REPEATS ?? 5);
  for (const n of sizes) {
    const file = isolated(JSON.parse(readFileSync(join(data, "size-" + n + ".json"), "utf8")).path);
    const bytes = statSync(file).size;
    const db = new DatabaseSync(file, { readOnly: true });
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all()
      .map(x => x.name);
    const counts = tables.map(name => ({
      table: name,
      rows: String(
        db.prepare('select count(*) n from "' + name.replaceAll('"', '""') + '"').get().n
      ),
    }));
    db.close();
    const digest = async () => {
      const hash = createHash("sha256");
      for await (const buf of createReadStream(file)) hash.update(buf);
      return hash.digest("hex");
    };
    const sha256 = await digest();
    const server = createServer((req, res) => {
      const path = req.url === "/replica-planning-image" ? file : join(site, req.url);
      if (path !== file && !path.startsWith(site + "/")) return res.writeHead(403).end();
      res.setHeader(
        "Content-Type",
        { ".html": "text/html", ".js": "application/javascript", ".wasm": "application/wasm" }[
          extname(path)
        ] ?? "application/octet-stream"
      );
      res.setHeader("Cache-Control", "no-store");
      createReadStream(path)
        .on("error", () => res.writeHead(404).end())
        .pipe(res);
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    try {
      for (let i = 0; i < repeats; i++)
        for (const mode of (process.env.TAU_STORAGE_MODES ?? "opfs,native,auto").split(",")) {
          const page = await browser.newPage();
          const phases = [];
          const task = randomUUID();
          let peakRustKiB = 0,
            peakFiles = 0,
            peakBytes = 0,
            traffic;
          const sample = () => {
            try {
              const rss = execFileSync("ps", ["-o", "rss=", "-p", String(native.pid)], {
                encoding: "utf8",
              });
              peakRustKiB = Math.max(peakRustKiB, Number(rss));
              const work = join(directory, "isolated.storage/work", task);
              const files = readdirSync(work);
              peakFiles = Math.max(peakFiles, files.length);
              peakBytes = Math.max(
                peakBytes,
                files.reduce((n, file) => n + statSync(join(work, file)).size, 0)
              );
            } catch (error) {
              if (error.code !== "ENOENT") console.warn("Storage sample unavailable", error.code);
            }
          };
          const timer = setInterval(sample, 1000);
          page.on("console", m => {
            if (m.text().startsWith("[replica-file-planning:phase] "))
              phases.push(JSON.parse(m.text().slice(m.text().indexOf("{"))));
            if (m.text().includes('"reason":"native-io"')) {
              const { count, bytes, peakHandles } = JSON.parse(
                m.text().slice(m.text().indexOf("{"))
              );
              traffic = { count, bytes, peakHandles };
            }
          });
          try {
            const lease =
              mode === "opfs"
                ? undefined
                : {
                    ...(await command({
                      action: "storage",
                      payload: { command: "open", task, scope, protocol: 1 },
                    })),
                    url: `http://127.0.0.1:${port}/io`,
                  };
            await page.goto(
              "http://127.0.0.1:" + server.address().port + "/validation/replication/index.html"
            );
            const result = await page.evaluate(input => window.runReplicaFilePlanning(input), {
              bytes,
              sha256,
              tables,
              lease,
              auto: mode === "auto",
            });
            if (
              result.integrity !== "ok" ||
              !result.corruptRejected ||
              result.foreignKeys.length ||
              result.filesAfterClose !== 0 ||
              JSON.stringify(result.counts) !== JSON.stringify(counts)
            )
              throw Error("Parity failed");
            const row = {
              mode,
              n,
              i,
              bytes,
              sha256,
              phases,
              ms: result.elapsedMs,
              wasmBytes: result.wasmHeapAllocatedBytes,
              peakRustKiB,
              peakFiles,
              peakBytes,
              traffic: { ...traffic, ...result.traffic },
              remaining: result.filesAfterClose,
            };
            record(row);
            console.log(mode, n, i, row.ms);
          } catch (error) {
            record({ mode, n, i, phases, error: String(error) });
            throw error;
          } finally {
            clearInterval(timer);
            await page.close();
            if (mode !== "opfs") {
              await command({ action: "storage", payload: { command: "close", task, scope } });
            }
          }
          if (mode !== "opfs" && readdirSync(join(directory, "isolated.storage/work")).length)
            throw new Error("Leaked lease");
        }
      if ((await digest()) !== sha256) throw new Error("Source changed");
    } finally {
      server.close();
    }
  }
} finally {
  native.stdin.end('{"action":"stop"}\n');
  await browser.close();
}
