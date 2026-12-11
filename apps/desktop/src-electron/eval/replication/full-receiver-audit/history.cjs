const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { createRequire } = require("node:module");
const Database = createRequire(path.resolve("apps/desktop/package.json"))("better-sqlite3");
const { localKey, canonical } = require("./metadata.cjs");
const { Y, readNodeDocument, collectNodeDocumentResources } = require(
  path.resolve(process.argv[5])
);
const directory = path.resolve(process.argv[4]);
const scoped = process.argv[6] === "--scope-proof";
const expectedInputs =
  process.argv[6] && !scoped
    ? new Map(
        JSON.parse(fs.readFileSync(path.resolve(process.argv[6]), "utf8")).map(row => [
          row.document,
          row,
        ])
      )
    : new Map();
const explicitInputsOnly = process.argv[7] === "--explicit-input-only";
const constructedLibrary = process.argv[8] === "--constructed-library";
assert(!process.argv[8] || constructedLibrary, "unknown-history-audit-mode");
assert(!constructedLibrary || scoped, "constructed-history-needs-physical-proof");
assert(!process.argv[7] || explicitInputsOnly || scoped, "unknown-history-audit-scope");
if (process.argv[6] && !scoped) assert(expectedInputs.size, "expected-document-input-scan-empty");
const text = node =>
  typeof node.text === "string" ? node.text : (node.children ?? []).map(text).join("");
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
function fileSha(file) {
  const stream = fs.openSync(file, "r");
  const digest = crypto.createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const count = fs.readSync(stream, buffer);
      if (!count) return digest.digest("hex");
      digest.update(buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(stream);
  }
}
const names = process.argv.slice(2, 4).map(file => path.resolve(file));
const originalHashes = names.map(fileSha);
const proofFile = scoped ? path.resolve(process.argv[7]) : undefined;
const proofHash = scoped ? fileSha(proofFile) : undefined;
const scopeProof = scoped ? JSON.parse(fs.readFileSync(proofFile, "utf8")) : undefined;
if (scoped) {
  assert(scopeProof.passed && scopeProof.inputFilesUnchanged, "physical-scope-proof-not-passed");
  assert.deepEqual(
    scopeProof.inputs,
    names.map((file, index) => ({ file, sha256: originalHashes[index] })),
    "physical-scope-proof-input-differs"
  );
  for (const file of names)
    assert(
      !fs.existsSync(file + "-wal") || fs.statSync(file + "-wal").size === 0,
      "scoped-history-input-has-wal"
    );
}
const reports = [];
const localReports = [];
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
for (const file of names) {
  const scope = scoped
    ? scopeProof[file === names[0] ? "localReadOnlyOriginals" : "targetLocalReadOnlyOriginals"]
    : undefined;
  const localDocuments = new Set(scope?.localOnlyDocuments ?? []);
  if (scoped) {
    assert.equal(scope.unclassifiedUnboundRows, 0, "unproved-local-history-scope");
    assert.equal(localDocuments.size, scope.localOnlyDocuments.length);
    if (localDocuments.size)
      assert(
        scope.preparationWitness?.inputHashesUnchanged,
        "missing-local-history-original-proof"
      );
  }
  const local = {
    current: new Map(),
    history: new Map(),
    currentNodes: 0,
    currentManagedReferences: 0,
    managedReferences: 0,
    unresolvedMaterials: 0,
    operations: new Set(),
  };
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma("query_only=ON");
  db.exec("BEGIN");
  const bound = scoped
    ? db.prepare(
        "SELECT 1 FROM replica_identity WHERE table_name=? AND (local_key=? OR local_key=?)"
      )
    : undefined;
  const assertScope = (table, key, isLocal) => {
    if (!scoped) return;
    assert.equal(
      Boolean(bound.get(table, localKey(key), canonical(key))),
      !isLocal,
      "history-scope-binding-differs"
    );
  };
  const resources = new Set(db.prepare("SELECT id FROM resource_blobs").pluck().all());
  const current = new Map();
  const matchedCurrentInputs = new Set(),
    matchedHistoricalInputs = new Set(),
    matchedInitialInputs = new Set();
  let currentNodes = 0,
    currentManagedReferences = 0;
  for (const row of db
    .prepare(
      "SELECT d.content_id,d.document_id,s.state_hash,s.state FROM content_documents d JOIN content_document_states s ON s.content_id=d.content_id ORDER BY d.document_id"
    )
    .iterate()) {
    assert.equal(sha(row.state), row.state_hash);
    const isLocal = localDocuments.has(row.document_id);
    assertScope("content_documents", [{ kind: "integer", value: String(row.content_id) }], isLocal);
    const doc = new Y.Doc({ gc: false });
    try {
      Y.applyUpdate(doc, row.state);
      assert(!doc.store.pendingStructs && !doc.store.pendingDs);
      const value = readNodeDocument(doc);
      if (expectedInputs.has(row.document_id)) {
        assert.equal(
          value.content.map(text).join(""),
          expectedInputs.get(row.document_id).text,
          "expected-current-document-input-differs"
        );
        matchedCurrentInputs.add(row.document_id);
      }
      if (isLocal) local.currentNodes += value.content.length;
      else currentNodes += value.content.length;
      for (const reference of collectNodeDocumentResources(doc)) {
        if (!reference.startsWith("tau-resource:")) continue;
        assert(resources.has(reference.slice(13)));
        if (isLocal) local.currentManagedReferences++;
        else currentManagedReferences++;
      }
      (isLocal ? local.current : current).set(row.document_id, sha(Y.encodeStateAsUpdate(doc)));
    } finally {
      doc.destroy();
    }
  }
  if (explicitInputsOnly) {
    assert(expectedInputs.size > 0, "explicit-document-input-scan-empty");
    assert.equal(current.size, expectedInputs.size, "unaccounted-constructed-document");
  } else if (constructedLibrary) {
    const counts = scopeProof.tables.content_document_states;
    const unbound = file === names[0] ? "unboundSourceRows" : "unboundTargetRows";
    assert(
      counts && Number.isSafeInteger(counts.boundRows) && Number.isSafeInteger(counts[unbound]),
      "constructed-current-state-count-witness-missing"
    );
    assert(counts.boundRows + counts[unbound] > 0, "constructed-history-scan-empty");
    assert.equal(
      current.size + local.current.size,
      counts.boundRows + counts[unbound],
      "constructed-current-state-scan-incomplete"
    );
  } else assert(current.size + local.current.size > 4000);
  assert.equal(local.current.size, localDocuments.size, "missing-local-current-document");
  const versions = new Map(
    db
      .prepare("SELECT * FROM content_history_versions ORDER BY id")
      .all()
      .map(row => [row.id, row])
  );
  const inventories = new Map(
    db
      .prepare("SELECT version_id,data FROM content_history_resources")
      .all()
      .map(row => [row.version_id, JSON.parse(row.data)])
  );
  assert.equal(versions.size, inventories.size);
  if (explicitInputsOnly && versions.size === 0)
    assert([...expectedInputs.values()].every(input => input.currentOnly === true));
  else assert(versions.size > 0);
  const history = new Map();
  let managedReferences = 0,
    unresolvedMaterials = 0;
  const operations = new Set();
  for (const version of versions.values()) {
    const isLocal = localDocuments.has(version.document_id);
    assertScope("content_history_versions", [{ kind: "text", value: version.id }], isLocal);
    const data = inventories.get(version.id);
    assert(data);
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
    const bytes = payload(version);
    assert.equal(
      sha(Buffer.concat([Buffer.from(JSON.stringify(header)), bytes])),
      data.payloadHash
    );
    const chain = [];
    const seen = new Set();
    let cursor = version;
    for (;;) {
      assert(cursor && cursor.document_id === version.document_id && !seen.has(cursor.id));
      seen.add(cursor.id);
      chain.push(cursor);
      if (cursor.checkpoint) break;
      cursor = versions.get(cursor.previous_id);
    }
    const doc = new Y.Doc({ gc: false });
    try {
      for (const part of chain.reverse()) {
        Y.applyUpdate(doc, payload(part));
        assert(!doc.store.pendingStructs && !doc.store.pendingDs);
      }
      assert.equal(sha(Y.encodeStateAsUpdate(doc)), data.stateHash);
      const value = readNodeDocument(doc);
      if (
        expectedInputs.has(version.document_id) &&
        !expectedInputs.get(version.document_id).currentOnly &&
        value.content.map(text).join("") === expectedInputs.get(version.document_id).text
      )
        matchedHistoricalInputs.add(version.document_id);
      if (
        expectedInputs.has(version.document_id) &&
        value.content.map(text).join("") === expectedInputs.get(version.document_id).initialText
      )
        matchedInitialInputs.add(version.document_id);
      const references = collectNodeDocumentResources(doc);
      const managed = [
        ...new Set(
          references.filter(ref => ref.startsWith("tau-resource:")).map(ref => ref.slice(13))
        ),
      ].sort();
      assert.deepEqual(managed, data.resources);
      for (const id of managed) {
        assert(resources.has(id));
        if (isLocal) local.managedReferences++;
        else managedReferences++;
      }
      const rawHashes = new Set(references.map(ref => sha(Buffer.from(ref))));
      for (const digest of data.unresolved) {
        assert(rawHashes.has(digest));
        if (isLocal) local.unresolvedMaterials++;
        else unresolvedMaterials++;
      }
      (isLocal ? local.history : history).set(version.id, data.stateHash);
      const metadata = JSON.parse(version.metadata);
      if (metadata.operationId)
        (isLocal ? local.operations : operations).add(
          version.document_id + "\0" + metadata.operationId
        );
    } finally {
      doc.destroy();
    }
  }
  db.exec("ROLLBACK");
  db.close();
  if (scoped) {
    const suffix = file === names[0] ? "Source" : "Target";
    assert.equal(local.current.size, scopeProof.tables.content_documents[`unbound${suffix}Rows`]);
    assert.equal(
      local.history.size,
      scopeProof.tables.content_history_versions[`unbound${suffix}Rows`]
    );
  }
  localReports.push(local);
  assert.equal(
    matchedCurrentInputs.size,
    expectedInputs.size,
    "missing-expected-current-document-input"
  );
  assert.equal(
    matchedHistoricalInputs.size,
    [...expectedInputs.values()].filter(input => !input.currentOnly).length,
    "missing-expected-historical-document-input"
  );
  assert.equal(
    matchedInitialInputs.size,
    [...expectedInputs.values()].filter(input => input.initialText !== undefined).length,
    "missing-expected-initial-document-input"
  );
  reports.push({
    current,
    history,
    currentNodes,
    currentManagedReferences,
    managedReferences,
    unresolvedMaterials,
    operations: operations.size,
    expectedInputDocuments: matchedCurrentInputs.size,
    expectedHistoricalInputDocuments: matchedHistoricalInputs.size,
    expectedInitialInputDocuments: matchedInitialInputs.size,
  });
}
assert.deepEqual(reports[0], reports[1]);
assert.deepEqual(names.map(fileSha), originalHashes);
if (scoped) {
  assert.equal(fileSha(proofFile), proofHash, "physical-scope-proof-changed");
  for (const file of names)
    assert(
      !fs.existsSync(file + "-wal") || fs.statSync(file + "-wal").size === 0,
      "scoped-history-input-has-wal"
    );
}
const report = {
  passed: true,
  fullLibraryScaleRequired: !explicitInputsOnly && !constructedLibrary,
  constructedLibrary,
  readOnlyIndependentAudit: true,
  sourceOnly: false,
  scope: expectedInputs.size
    ? "current Yjs states, all archived versions and independent creation or edit input expectations"
    : "current Yjs states and all existing archived versions; no new user operations generated",
  currentDocumentsPerReplica: reports[0].current.size,
  currentTopLevelNodesPerReplica: reports[0].currentNodes,
  currentManagedReferencesPerReplica: reports[0].currentManagedReferences,
  currentReplays: [...reports, ...localReports].reduce((n, r) => n + r.current.size, 0),
  historyVersionsPerReplica: reports[0].history.size,
  historyReplays: [...reports, ...localReports].reduce((n, r) => n + r.history.size, 0),
  distinctHistoricalDocumentOperations: reports[0].operations,
  historyManagedReferencesPerReplica: reports[0].managedReferences,
  retainedUnresolvedHistoricalMaterialsPerReplica: reports[0].unresolvedMaterials,
  inputFilesUnchanged: true,
  sourceAndReceiverCompared: true,
  physicalPhone: false,
  expectedNewDocumentInputsPerReplica: reports[0].expectedInputDocuments,
  expectedNewArchivedDocumentInputsPerReplica: reports[0].expectedHistoricalInputDocuments,
  expectedNewInitialDocumentInputsPerReplica: reports[0].expectedInitialInputDocuments,
  ...(scoped
    ? {
        scopeProofSha256: proofHash,
        localOnlyReplayed: localReports.map(row => ({
          currentDocuments: row.current.size,
          historyVersions: row.history.size,
          currentNodes: row.currentNodes,
          currentManagedReferences: row.currentManagedReferences,
          historyManagedReferences: row.managedReferences,
          unresolvedHistoricalMaterials: row.unresolvedMaterials,
          operations: row.operations.size,
        })),
        allSourceAndReceiverHistoriesReplayed: true,
      }
    : {}),
};
fs.writeFileSync(
  path.join(directory, "independent-full-history-audit.json"),
  JSON.stringify(report, null, 2) + "\n"
);
console.log(JSON.stringify(report));
