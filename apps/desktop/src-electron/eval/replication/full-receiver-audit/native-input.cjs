const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { createRequire } = require("node:module");
const Database = createRequire(path.resolve("apps/desktop/package.json"))("better-sqlite3");
const { Y, readNodeDocument, collectNodeDocumentResources } = require(
  path.resolve(process.argv[4])
);
const history = process.argv[2] === "--native-history";
assert(history || process.argv[2] === "--native-resources");
const directory = path.resolve(process.argv[3]);
const summary = JSON.parse(fs.readFileSync(path.join(directory, "summary.json"), "utf8"));
assert(summary.sourceUnchanged);
assert(history ? summary.realBodySamples : summary.nativeBusinessWrites);
const source = history ? summary.originalFile : summary.sourceFile;
const sourceHash = history ? summary.originalHash : summary.sourceHash;
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
function fileHash(file) {
  const fd = fs.openSync(file, "r"),
    digest = crypto.createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const count = fs.readSync(fd, buffer);
      if (!count) return digest.digest("hex");
      digest.update(buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
}
assert.equal(fileHash(source), sourceHash);
const file = path.join(directory, history ? "library.db" : "main.db");
const before = fileHash(file);
const db = new Database(file, { readonly: true, fileMustExist: true });
db.pragma("query_only=ON");
db.exec("BEGIN");
const text = node =>
  typeof node.text === "string" ? node.text : (node.children ?? []).map(text).join("");
function paragraph(nodes, id) {
  for (const node of nodes) {
    if (
      id
        ? node.collabId === id
        : node.type === "paragraph" &&
          typeof node.collabId === "string" &&
          node.children?.some(child => typeof child.text === "string" && child.text.length > 2)
    )
      return node;
    const nested = paragraph(node.children ?? [], id);
    if (nested) return nested;
  }
}
function payload(row) {
  assert(Buffer.isBuffer(row.state) && row.state.length);
  if (row.payload_codec === "raw") return row.state;
  assert.equal(row.payload_codec, "gzip-v1");
  assert(row.state.length > 36);
  const bytes = zlib.gunzipSync(row.state.subarray(36));
  assert.equal(bytes.length, row.state.readUInt32LE(0));
  assert.equal(sha(bytes), row.state.subarray(4, 36).toString("hex"));
  return bytes;
}
let replayed = 0,
  textOperations = 0,
  dependencies = 0,
  rawFiles = 0;
try {
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  const fixture = history
    ? JSON.parse(fs.readFileSync(path.join(directory, "fixture.json"), "utf8"))
    : undefined;
  const samples = history ? fixture.documents : summary.samples;
  assert(samples.length);
  const versions = new Map(
    db
      .prepare("SELECT * FROM content_history_versions")
      .all()
      .map(row => [row.id, row])
  );
  const inventories = new Map(
    db
      .prepare("SELECT version_id,data FROM content_history_resources")
      .all()
      .map(row => [row.version_id, JSON.parse(row.data)])
  );
  const resources = new Map(
    db
      .prepare("SELECT id,manifest FROM resource_blobs")
      .all()
      .map(row => [row.id, JSON.parse(row.manifest)])
  );
  assert.equal(versions.size, inventories.size);
  for (const [sampleIndex, sample] of samples.entries()) {
    const document = history ? sample.document : sample.documentId;
    const expected = new Map(sample.states.map(state => [state.hash, state]));
    const states = [...versions.values()]
      .filter(version => version.document_id === document)
      .sort((a, b) => a.sequence - b.sequence);
    assert(states.length);
    if (history) assert.equal(states.length, fixture.rounds + 1);
    const observed = new Set();
    const baseline = history ? paragraph(sample.states[0].content) : undefined;
    if (history) assert(baseline);
    let expectedText = baseline ? text(baseline) : undefined;
    for (const [index, version] of states.entries()) {
      const chain = [],
        seen = new Set();
      let current = version;
      for (;;) {
        assert(current && current.document_id === document && !seen.has(current.id));
        seen.add(current.id);
        chain.push(current);
        if (current.checkpoint) break;
        current = versions.get(current.previous_id);
      }
      const inventory = inventories.get(version.id);
      assert(inventory);
      const header = [
        version.id,
        version.document_id,
        version.version_key,
        version.previous_id,
        version.target_id,
        version.checkpoint,
        version.metadata,
        version.retired,
      ];
      assert.equal(
        sha(Buffer.concat([Buffer.from(JSON.stringify(header)), payload(version)])),
        inventory.payloadHash
      );
      const doc = new Y.Doc({ gc: false });
      try {
        for (const part of chain.reverse()) {
          Y.applyUpdate(doc, payload(part));
          assert(!doc.store.pendingStructs && !doc.store.pendingDs);
        }
        const hash = sha(Y.encodeStateAsUpdate(doc)),
          value = readNodeDocument(doc);
        const state = history ? sample.states[index] : expected.get(hash);
        assert(state, "archived version was not an accepted input");
        assert.equal(hash, state.hash);
        assert.equal(hash, inventory.stateHash);
        assert.equal(
          sha(Buffer.from(JSON.stringify(value.content))),
          sha(Buffer.from(JSON.stringify(state.content)))
        );
        observed.add(hash);
        if (history) {
          if (index) {
            expectedText =
              index % 7 === 0
                ? expectedText.slice(1)
                : `[移动${sampleIndex}:${index}]` + expectedText;
            textOperations++;
          }
          const actualParagraph = paragraph(value.content, baseline.collabId);
          assert(actualParagraph);
          assert.equal(sha(Buffer.from(text(actualParagraph))), sha(Buffer.from(expectedText)));
        }
        const managed = [
          ...new Set(
            collectNodeDocumentResources(doc)
              .filter(reference => reference.startsWith("tau-resource:"))
              .map(reference => reference.slice(13))
          ),
        ].sort();
        assert.deepEqual(managed, inventory.resources);
        assert.deepEqual(inventory.unresolved, []);
        for (const id of managed) {
          assert(resources.has(id));
          dependencies++;
        }
        replayed++;
      } finally {
        doc.destroy();
      }
    }
    assert.deepEqual([...observed].sort(), [...expected.keys()].sort());
    const final = db
      .prepare(
        "SELECT s.state FROM content_documents d JOIN content_document_states s USING(content_id) WHERE d.document_id=?"
      )
      .get(document);
    assert(final);
    assert.equal(sha(final.state), sample.states.at(-1).hash);
  }
  const originals = JSON.parse(
    fs.readFileSync(
      path.join(history ? directory : path.dirname(source), "original-resources.json"),
      "utf8"
    )
  );
  assert(originals.length);
  const bytes = history ? originals : [...originals, ...summary.resourceRecords];
  for (const record of bytes) {
    const id = record.reference.slice("tau-resource:".length),
      manifest = resources.get(id);
    assert(manifest && manifest.rootHash === id);
    const row = history
      ? { file_path: record.file }
      : db.prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?").get(id);
    assert(row);
    const local = path.resolve(row.file_path);
    assert(!path.relative(directory, local).startsWith("..") && local !== directory);
    assert.equal(fileHash(local), record.hash);
    assert.equal(fs.statSync(local).size, manifest.size);
    const fd = fs.openSync(local, "r");
    try {
      for (const chunk of manifest.chunks) {
        const part = Buffer.alloc(chunk.size);
        let offset = 0;
        while (offset < part.length) {
          const count = fs.readSync(fd, part, offset, part.length - offset);
          assert(count > 0);
          offset += count;
        }
        assert.equal(sha(part), chunk.sha256);
      }
      assert.equal(fs.readSync(fd, Buffer.alloc(1)), 0);
    } finally {
      fs.closeSync(fd);
    }
    rawFiles++;
  }
  for (const original of originals) assert.equal(fileHash(original.file), original.hash);
} finally {
  db.exec("ROLLBACK");
  db.close();
}
assert.equal(fileHash(file), before);
assert.equal(fileHash(source), sourceHash);
const result = {
  passed: true,
  readOnlyIndependentAudit: true,
  scope: history
    ? "actual native history inputs and original resource bytes"
    : "actual native cold-write inputs and original/new resource bytes",
  historyReplays: replayed,
  independentlyDerivedTextOperations: textOperations,
  resourceDependenciesVerified: dependencies,
  originalAndNewFilesVerified: rawFiles,
  sourceAndReceiverFilesUnchanged: true,
  crossDeviceTransportVerified: false,
  physicalPhone: false,
};
fs.writeFileSync(
  path.join(directory, "independent-native-input-audit.json"),
  JSON.stringify(result, null, 2) + "\n"
);
console.log(JSON.stringify(result));
