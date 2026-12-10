const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
const { canonical } = require("./metadata.cjs");
const Database = createRequire(path.resolve("apps/desktop/package.json"))("better-sqlite3");
const [source, target, output, requireFields] = process.argv.slice(2);
assert.notEqual(path.resolve(source), path.resolve(target), "field-audit-needs-distinct-files");
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const fileSha = file => {
  const fd = fs.openSync(file, "r"),
    hash = crypto.createHash("sha256"),
    bytes = Buffer.alloc(1024 ** 2);
  try {
    for (;;) {
      const count = fs.readSync(fd, bytes);
      if (!count) return hash.digest("hex");
      hash.update(bytes.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
};
const json = bytes => {
  try {
    return JSON.parse(
      typeof bytes === "string"
        ? bytes
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    );
  } catch {
    throw new Error("field-audit-json-invalid");
  }
};
const hashes = [source, target].map(fileSha);
const mb = 1024 ** 2;
const digest = value => {
  assert(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
  return value;
};
const count = (value, max) => {
  const n = Number(value);
  assert(
    typeof value === "string" && Number.isSafeInteger(n) && n > 0 && n <= max && String(n) === value
  );
  return n;
};
const dbs = [source, target].map(file => {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma("query_only=ON");
  db.exec("BEGIN");
  return db;
});
try {
  const roots = new Set(),
    totals = [];
  for (const db of dbs) {
    const total = { roots: 0, pages: 0, chunks: 0 };
    for (const row of db
      .prepare("SELECT kind,lower(hex(hash)) AS hash,bytes FROM replica_field_objects")
      .iterate()) {
      assert(Object.hasOwn(total, row.kind));
      assert(row.bytes.length > 0 && row.bytes.length <= mb);
      assert.equal(sha(row.bytes), digest(row.hash), "field-object-sha-mismatch");
      total[row.kind]++;
    }
    totals.push(total);
    for (const { payload } of db.prepare("SELECT payload FROM replica_events").iterate()) {
      const frame = json(payload),
        event = frame.kind === "publication" ? frame.event : frame;
      for (const mutation of event.mutations ?? [])
        for (const field of Object.values(mutation.fields ?? {}))
          if (field && typeof field === "object" && Object.hasOwn(field, "$tauField")) {
            assert.deepEqual(Object.keys(field), ["$tauField"]);
            roots.add(digest(field.$tauField));
          }
    }
  }
  const lengths = [],
    closures = [];
  for (const db of dbs) {
    const read = db.prepare("SELECT bytes FROM replica_field_objects WHERE kind=? AND hash=?");
    const object = (kind, hash) => {
      const row = read.get(kind, Buffer.from(digest(hash), "hex"));
      assert(row, "field-closure-object-missing");
      assert.equal(sha(row.bytes), hash, "field-closure-sha-mismatch");
      return row.bytes;
    };
    const manifest = (kind, hash) => {
      const bytes = object(kind, hash),
        raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        value = json(raw);
      assert(canonical(value) === raw, "field-manifest-not-canonical");
      return value;
    };
    const result = new Map();
    // 校验所有缓存根；跨端只要求实际历史事件引用的闭包，额外本机缓存不构成事实差异。
    const allRoots = new Set([
      ...roots,
      ...db
        .prepare("SELECT lower(hex(hash)) FROM replica_field_objects WHERE kind='roots'")
        .pluck()
        .all(),
    ]);
    for (const hash of allRoots) {
      const root = manifest("roots", hash);
      assert(
        Array.isArray(root) &&
          root.length === 5 &&
          root[0] === "tau.field@1" &&
          root[1] === "canonical-field-json@1"
      );
      const length = count(root[2], 256 * mb),
        chunks = Math.ceil(length / mb);
      assert(length > mb && Array.isArray(root[4]) && root[4].length === Math.ceil(chunks / 1024));
      digest(root[3]);
      const whole = crypto.createHash("sha256"),
        decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
        text = [];
      let offset = 0;
      for (const [index, page] of root[4].entries()) {
        assert(Array.isArray(page) && page.length === 2);
        const size = count(page[0], 1024);
        assert.equal(size, Math.min(1024, chunks - index * 1024));
        const material = manifest("pages", digest(page[1]));
        assert(
          Array.isArray(material) &&
            material.length === 2 &&
            material[0] === "tau.field-parts@1" &&
            Array.isArray(material[1]) &&
            material[1].length === size
        );
        for (const part of material[1]) {
          assert(Array.isArray(part) && part.length === 2);
          const size = count(part[0], mb);
          assert.equal(size, Math.min(mb, length - offset));
          const bytes = object("chunks", digest(part[1]));
          assert.equal(bytes.length, size);
          whole.update(bytes);
          text.push(decoder.decode(bytes, { stream: true }));
          offset += size;
        }
      }
      assert.equal(offset, length);
      assert.equal(whole.digest("hex"), root[3]);
      text.push(decoder.decode());
      const raw = text.join(""),
        value = json(raw);
      assert(value && typeof value === "object" && ["values", "reference"].includes(value.kind));
      assert(canonical(value) === raw, "field-value-not-canonical");
      result.set(hash, { bytes: length, sha256: root[3] });
    }
    closures.push(result);
  }
  for (const hash of roots) {
    assert.deepEqual(closures[0].get(hash), closures[1].get(hash));
    lengths.push(closures[0].get(hash).bytes);
  }
  if (requireFields === "--require-fields")
    assert(roots.size > 0 && Math.max(...lengths) > 2 * mb, "large-field-audit-empty");
  const report = {
    passed: true,
    independentReadOnlyFieldAudit: true,
    objectsValidated: totals,
    referencedRootsCompared: roots.size,
    maxLogicalFieldBytes: Math.max(0, ...lengths),
    sourceAndReceiverUnchanged: true,
  };
  for (const db of dbs) db.close();
  assert.deepEqual([source, target].map(fileSha), hashes);
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
} finally {
  for (const db of dbs) if (db.open) db.close();
}
