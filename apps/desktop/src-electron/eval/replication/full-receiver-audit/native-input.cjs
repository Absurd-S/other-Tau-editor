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
const typed = process.argv[2] === "--typed-plugin";
assert(history || typed || process.argv[2] === "--native-resources");
const directory = path.resolve(process.argv[3]);
const summary = JSON.parse(fs.readFileSync(path.join(directory, "summary.json"), "utf8"));
assert(summary.sourceUnchanged);
assert(
  history
    ? summary.realBodySamples
    : typed
      ? summary.typedPluginInputs
      : summary.nativeBusinessWrites
);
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
const file = path.join(directory, history ? "library.db" : typed ? "final-native.db" : "main.db");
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
  currentOnlyBaselines = 0,
  textOperations = 0,
  dependencies = 0,
  rawFiles = 0;
try {
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  const fixture = history
    ? JSON.parse(fs.readFileSync(path.join(directory, "fixture.json"), "utf8"))
    : undefined;
  const samples = history
    ? fixture.documents
    : typed
      ? summary.typedPluginInputs.samples
      : summary.samples;
  assert(samples.length);
  if (typed) {
    const expectation = JSON.parse(
      fs.readFileSync(path.join(directory, "typed-input-expectations.json"), "utf8")
    );
    assert.equal(expectation.recordedBeforeBusinessWrites, true);
    assert.deepEqual(summary.typedPluginInputs.plans, expectation.plans);
    const actions = fs
      .readFileSync(path.join(directory, "typed-action-inputs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(line => JSON.parse(line));
    assert.equal(actions.length, expectation.plans.length);
    const restores = fs
      .readFileSync(path.join(directory, "typed-restore-inputs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(line => JSON.parse(line));
    assert.equal(restores.length, expectation.plans.length);
    const sampleKeys = new Set(samples.map(sample => sample.key));
    assert.equal(sampleKeys.size, expectation.plans.length * 2);
    const peerFile = path.join(directory, "desktop.db"),
      peerHash = fileHash(peerFile);
    const peer = new Database(peerFile, { readonly: true, fileMustExist: true });
    peer.pragma("query_only=ON");
    peer.exec("BEGIN");
    try {
      for (const plan of expectation.plans) {
        const childKey = plan.deletedAt === "native" ? plan.nativeKey : plan.desktopKey;
        const parentKey = plan.deletedAt === "native" ? plan.desktopKey : plan.nativeKey;
        const action = actions.find(action => action.round === plan.round);
        assert(action);
        assert.equal(action.key, childKey);
        assert.equal(action.parentKey, parentKey);
        for (const [key, initial] of [
          [plan.nativeKey, plan.nativeText],
          [plan.desktopKey, plan.desktopText],
        ]) {
          const sample = samples.find(sample => sample.key === key);
          assert(sample);
          assert.deepEqual(
            [...new Set(sample.states.map(state => state.content.map(text).join("")))].sort(),
            [...new Set([initial, ...(key === childKey ? [plan.editedText] : [])])].sort(),
            "missing-actual-plugin-body-input"
          );
          for (const side of [db, peer]) {
            const rows = side
              .prepare(
                "SELECT e.id,e.meta,e.content_id,e.storage_contract,c.create_time,c.ref_count,c.content,d.document_id FROM plugin_entities e JOIN contents c ON c.id=e.content_id JOIN content_documents d ON d.content_id=c.id WHERE e.plugin_id=? AND e.key=?"
              )
              .all(expectation.pluginId, key);
            assert.equal(rows.length, 1);
            const row = rows[0];
            assert.equal(row.document_id, sample.documentId);
            assert.deepEqual(JSON.parse(row.storage_contract), expectation.storage);
            assert.equal(
              row.ref_count,
              side
                .prepare(
                  "SELECT (SELECT count(*) FROM plugin_entities WHERE content_id=?)+(SELECT count(*) FROM plugin_operations WHERE entity='plugin-entity' AND action='delete' AND json_extract(payload,'$.row.content_id')=? AND json_extract(payload,'$.contentCreatedAt')=?)"
                )
                .pluck()
                .get(row.content_id, row.content_id, row.create_time),
              "active-owner-and-retained-restore-snapshot-count-differs"
            );
            assert.equal(
              JSON.parse(row.content).map(text).join(""),
              key === childKey ? plan.editedText : initial
            );
            if (key === childKey) {
              const parent = side
                .prepare("SELECT id FROM plugin_entities WHERE plugin_id=? AND key=?")
                .get(expectation.pluginId, parentKey);
              assert(parent);
              const meta = JSON.parse(row.meta);
              assert.equal(meta.parent, String(parent.id));
              assert.equal(meta.literal, action.literal, "typed-plugin-plain-value-differs");
              assert.equal(meta.asset, plan.resource);
              const operations = side
                .prepare(
                  "SELECT payload,restored_time FROM plugin_operations WHERE plugin_id=? AND entity='plugin-entity' AND action='delete' AND json_extract(payload,'$.row.key')=?"
                )
                .all(expectation.pluginId, key);
              assert.equal(operations.length, 1);
              assert(operations[0].restored_time !== null);
              const snapshot = JSON.parse(operations[0].payload);
              assert.equal(snapshot.row.content_id, row.content_id);
              assert.equal(snapshot.contentCreatedAt, row.create_time);
              const receivingSide = plan.deletedAt === "native" ? peer : db;
              if (side === receivingSide) {
                const before = restores.find(input => input.round === plan.round);
                assert(before);
                assert.deepEqual(snapshot, {
                  ...JSON.parse(before.payload),
                  restoredRow: { id: row.id },
                });
              }
            }
          }
        }
      }
    } finally {
      peer.exec("ROLLBACK");
      peer.close();
    }
    assert.equal(fileHash(peerFile), peerHash);
  }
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
    const untouchedParent =
      typed &&
      summary.typedPluginInputs.plans.some(
        plan => (plan.deletedAt === "native" ? plan.desktopKey : plan.nativeKey) === sample.key
      );
    assert(states.length || (untouchedParent && expected.size === 1));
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
        inventory.payloadHash,
        "history-archive-payload-differs"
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
    const final = db
      .prepare(
        "SELECT s.state FROM content_documents d JOIN content_document_states s USING(content_id) WHERE d.document_id=?"
      )
      .get(document);
    assert(final);
    assert.equal(sha(final.state), sample.states.at(-1).hash);
    if (!states.length) {
      const state = expected.get(sha(final.state));
      assert(state);
      const doc = new Y.Doc({ gc: false });
      try {
        Y.applyUpdate(doc, final.state);
        assert(!doc.store.pendingStructs && !doc.store.pendingDs);
        assert.deepEqual(readNodeDocument(doc).content, state.content);
        for (const reference of collectNodeDocumentResources(doc))
          if (reference.startsWith("tau-resource:")) assert(resources.has(reference.slice(13)));
        observed.add(state.hash);
        currentOnlyBaselines++;
      } finally {
        doc.destroy();
      }
    }
    assert.deepEqual([...observed].sort(), [...expected.keys()].sort());
  }
  const originals = typed
    ? summary.typedPluginInputs.resourceRecords
    : JSON.parse(
        fs.readFileSync(
          path.join(history ? directory : path.dirname(source), "original-resources.json"),
          "utf8"
        )
      );
  assert(originals.length);
  const bytes = history || typed ? originals : [...originals, ...summary.resourceRecords];
  const peerFile = path.join(directory, "desktop.db"),
    peerHash = typed ? fileHash(peerFile) : undefined;
  const bytePeer = typed
    ? new Database(peerFile, { readonly: true, fileMustExist: true })
    : undefined;
  if (bytePeer) {
    bytePeer.pragma("query_only=ON");
    bytePeer.exec("BEGIN");
  }
  try {
    for (const side of bytePeer ? [db, bytePeer] : [db])
      for (const record of bytes) {
        const id = record.reference.slice("tau-resource:".length),
          manifest = resources.get(id);
        assert(manifest && manifest.rootHash === id);
        const row = history
          ? { file_path: record.file }
          : side.prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?").get(id);
        if (typed) {
          const logical = side.prepare("SELECT manifest FROM resource_blobs WHERE id=?").get(id);
          assert(logical);
          assert.deepEqual(JSON.parse(logical.manifest), manifest);
        }
        assert(row);
        const local = path.resolve(row.file_path);
        assert(!path.relative(directory, local).startsWith("..") && local !== directory);
        assert.equal(fileHash(local), record.hash, "resource-original-bytes-differ");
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
  } finally {
    if (bytePeer) {
      bytePeer.exec("ROLLBACK");
      bytePeer.close();
    }
  }
  if (typed) assert.equal(fileHash(peerFile), peerHash);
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
    : typed
      ? "typed plugin body inputs, archived states and retained original resource bytes"
      : "actual native cold-write inputs and original/new resource bytes",
  historyReplays: replayed,
  uneditedCurrentBaselinesVerified: currentOnlyBaselines,
  independentlyDerivedTextOperations: textOperations,
  resourceDependenciesVerified: dependencies,
  originalAndNewFilesVerified: rawFiles,
  rawFileReplicasVerified: typed ? 2 : 1,
  sourceAndReceiverFilesUnchanged: true,
  crossDeviceTransportVerified: false,
  physicalPhone: false,
};
fs.writeFileSync(
  path.join(directory, "independent-native-input-audit.json"),
  JSON.stringify(result, null, 2) + "\n"
);
console.log(JSON.stringify(result));
