const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { Metadata, compareMetadata } = require("./metadata.cjs");
const Database = createRequire(path.resolve("apps/desktop/package.json"))("better-sqlite3");
const [source, target, output, ...flags] = process.argv.slice(2);
assert(source && target && output);
assert.notEqual(path.resolve(source), path.resolve(target), "metadata-audit-needs-distinct-files");
assert(
  flags.every(flag =>
    ["--subset", "--baseline-only", "--preserve-bindings", "--bindings-only"].includes(flag)
  )
);
assert(
  !flags.includes("--bindings-only") ||
    (flags.includes("--preserve-bindings") && !flags.includes("--baseline-only"))
);
function sha(file) {
  const digest = crypto.createHash("sha256"),
    fd = fs.openSync(file, "r"),
    buffer = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const size = fs.readSync(fd, buffer);
      if (!size) return digest.digest("hex");
      digest.update(buffer.subarray(0, size));
    }
  } finally {
    fs.closeSync(fd);
  }
}
const paths = [source, target],
  files = paths.flatMap(file => [file, ...(fs.existsSync(file + "-wal") ? [file + "-wal"] : [])]),
  before = files.map(sha),
  dbs = [];
let result;
try {
  for (const file of paths) {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    dbs.push(db);
    db.pragma("query_only=ON");
    db.pragma("cache_size=-32768");
    db.exec("BEGIN");
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  }
  const profiles = new Map(),
    [left, right] = dbs.map(db => new Metadata(db, "main", profiles));
  result = compareMetadata(left, right, {
    subset: flags.includes("--subset"),
    baselineOnly: flags.includes("--baseline-only"),
    preserveBindings: flags.includes("--preserve-bindings"),
    bindingsOnly: flags.includes("--bindings-only"),
  });
} finally {
  for (const db of dbs) db.close();
}
assert.deepEqual(files.map(sha), before, "metadata-audit-input-changed");
fs.writeFileSync(
  output,
  JSON.stringify(
    {
      passed: true,
      independentReadOnlyMetadata: true,
      ...result,
      inputFilesUnchanged: true,
      sha256: before,
    },
    null,
    2
  ) + "\n"
);
console.log(JSON.stringify({ passed: true, ...result, inputFilesUnchanged: true }));
