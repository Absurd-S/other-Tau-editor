const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
const { isDeepStrictEqual } = require("node:util");
const { execFileSync } = require("node:child_process");
const { Metadata, compareMetadata } = require("./metadata.cjs");
const Database = createRequire(path.resolve("apps/desktop/package.json"))("better-sqlite3");
const root = path.resolve(process.argv[2]);
const summary = JSON.parse(fs.readFileSync(path.join(root, "summary.json"), "utf8"));
const expected = JSON.parse(
  fs.readFileSync(path.join(root, "independent-input-expectations.json"), "utf8")
);
assert.equal(summary.passed, true);
assert.equal(expected.format, "full-business-input-expectations");
assert.equal(expected.recordedBeforeBusinessWrites, true);
assert.equal(summary.rounds, expected.rounds);
assert(expected.tasks.length && expected.documents.length && expected.liveEvents.length);
const files = [path.join(root, "final-native.db"), path.join(root, "final-desktop.db")];
const originals = summary.originals.slice(0, 2);
const allFiles = [...originals, ...files];
function sha(file) {
  const hash = crypto.createHash("sha256"),
    fd = fs.openSync(file, "r");
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const size = fs.readSync(fd, buffer);
      if (!size) return hash.digest("hex");
      hash.update(buffer.subarray(0, size));
    }
  } finally {
    fs.closeSync(fd);
  }
}
const before = allFiles.map(sha);
assert(
  isDeepStrictEqual(before.slice(0, 2), summary.originalHashes.slice(0, 2)),
  "original-library-hash-changed"
);
const dbs = files.map(file => new Database(file, { readonly: true, fileMustExist: true }));
const constructed = process.argv[5] === "--constructed-library";
assert(!process.argv[5] || constructed, "unknown business audit scope");
const report = {
  passed: false,
  originalLogicalRows: [],
  retainedEvents: [],
  retainedOutboxIndexes: [],
  preservedIdentityBindings: [],
  incrementalEvents: [],
  expectedTasks: 0,
  expectedLiveEvents: 0,
  expectedDeletedEvents: 0,
  expectedDocuments: 0,
  rawResourceFiles: 0,
  rawResourceBytes: 0,
  retainedOriginalResourceFiles: [],
  globalComparisons: {},
  physicalPhone: false,
};
const documentInputs = [];
const profiles = new Map();
const metadata = dbs.map(db => new Metadata(db, "main", profiles));
function verifyFile(file, manifest) {
  assert.equal(fs.statSync(file).size, manifest.size);
  const fd = fs.openSync(file, "r");
  let bytes = 0;
  try {
    for (const chunk of manifest.chunks) {
      const buffer = Buffer.alloc(chunk.size);
      assert.equal(fs.readSync(fd, buffer, 0, buffer.length, bytes), chunk.size);
      assert.equal(
        crypto.createHash("sha256").update(buffer).digest("hex"),
        chunk.sha256,
        "resource-chunk-checksum-differs"
      );
      bytes += chunk.size;
    }
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(bytes, manifest.size);
}
const text = node =>
  typeof node.text === "string" ? node.text : (node.children ?? []).map(text).join("");
function compare(sql, label) {
  const iterators = dbs.map(db => db.prepare(sql).safeIntegers(true).raw().iterate());
  let count = 0;
  for (;;) {
    const a = iterators[0].next(),
      b = iterators[1].next();
    assert.equal(a.done, b.done, `${label}-row-count-differs`);
    if (a.done) break;
    assert(isDeepStrictEqual(a.value, b.value), `${label}-row-differs-at-${count}`);
    count++;
  }
  assert(count, `${label}-scan-is-empty`);
  report.globalComparisons[label] = count;
}
try {
  for (const [side, db] of dbs.entries()) {
    db.pragma("query_only=ON");
    db.exec("BEGIN");
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    db.prepare("ATTACH DATABASE ? AS original").run(originals[side]);
    const originalMetadata = new Metadata(db, "original", profiles);
    const count = sql => Number(db.prepare(sql).pluck().get());
    const oldRows = count(
      "SELECT count(*) FROM original.replica_rows WHERE COALESCE(materialized,baseline)IS NOT NULL"
    );
    assert(oldRows > 600000, "real-full-library-required");
    if (constructed) {
      assert(
        count("SELECT count(*) FROM original.plugin_kv WHERE plugin_id='fixture.reading'") > 600000
      );
      assert(count("SELECT count(*) FROM original.content_history_versions") > 0);
    }
    const preserved = compareMetadata(originalMetadata, metadata[side], {
      subset: true,
      preserveBindings: true,
    });
    assert.equal(preserved.rows, oldRows, "original-logical-row-count-differs");
    assert.equal(
      count(
        "SELECT count(*) FROM original.replica_events o LEFT JOIN main.replica_events n USING(id) WHERE n.id IS NULL OR n.actor IS NOT o.actor OR n.sequence IS NOT o.sequence OR n.lamport IS NOT o.lamport OR n.payload IS NOT o.payload OR n.equivocated IS NOT o.equivocated"
      ),
      0,
      "changed-original-event"
    );
    assert.equal(
      count(
        "SELECT count(*) FROM original.replica_outbox o LEFT JOIN main.replica_outbox n USING(event_id) WHERE n.event_id IS NULL"
      ),
      0,
      "lost-original-outbox-index"
    );
    assert.equal(
      count(
        "SELECT count(*) FROM original.replica_state o LEFT JOIN main.replica_state n USING(id) WHERE n.id IS NULL OR n.source_id IS NOT o.source_id OR n.epoch IS NOT o.epoch OR n.actor_id IS NOT o.actor_id OR n.checkpoint IS NOT o.checkpoint"
      ),
      0,
      "changed-original-replica-binding"
    );
    assert.equal(
      count(
        "SELECT count(*) FROM original.schema_meta o LEFT JOIN main.schema_meta n USING(key) WHERE (o.key LIKE 'replica:profile:%' OR o.key LIKE 'replica:compiled:%' OR o.key LIKE 'replica:definition:%') AND (n.key IS NULL OR n.value IS NOT o.value)"
      ),
      0,
      "changed-original-profile-witness"
    );
    assert.equal(
      count("SELECT count(*) FROM replica_capture_batches"),
      0,
      "unconsumed-native-capture"
    );
    assert.equal(
      count("SELECT count(*) FROM replica_publication_pending"),
      0,
      "unsealed-new-input"
    );
    report.originalLogicalRows.push(oldRows);
    report.retainedEvents.push(count("SELECT count(*) FROM original.replica_events"));
    report.retainedOutboxIndexes.push(count("SELECT count(*) FROM original.replica_outbox"));
    report.preservedIdentityBindings.push(count("SELECT count(*) FROM original.replica_identity"));
    const originalFact = {
      get: (table, key, birth) => originalMetadata.binding({ table, key, birth }),
    };
    let incrementalEvents = 0,
      incrementalMutations = 0;
    // 本夹具只操作新建资料；旧事实出现在新事件中即为重复发布或意外改写。
    for (const row of db
      .prepare(
        "SELECT payload FROM main.replica_events WHERE id NOT IN (SELECT id FROM original.replica_events)"
      )
      .iterate()) {
      const event = JSON.parse(Buffer.from(row.payload).toString("utf8"));
      assert.equal(event.protocol, 1);
      assert(Array.isArray(event.mutations), "incremental-event-mutations-missing");
      incrementalEvents++;
      for (const mutation of event.mutations) {
        const ref = mutation.row;
        assert.equal(
          originalFact.get(ref.table, ref.key, ref.birth),
          undefined,
          "unchanged-original-fact-republished"
        );
        incrementalMutations++;
      }
    }
    assert(incrementalEvents > 0 && incrementalMutations > 0, "incremental-event-scan-empty");
    report.incrementalEvents.push({ events: incrementalEvents, mutations: incrementalMutations });
    let originalFiles = 0;
    for (const row of db
      .prepare(
        "SELECT f.blob_id,f.file_path,b.manifest FROM original.resource_local_files f JOIN original.resource_blobs b ON b.id=f.blob_id"
      )
      .iterate()) {
      const manifest = JSON.parse(row.manifest);
      assert.equal(manifest.rootHash, row.blob_id);
      verifyFile(row.file_path, manifest);
      assert(
        db
          .prepare("SELECT 1 FROM resource_blobs WHERE id=? AND manifest=?")
          .get(row.blob_id, row.manifest),
        "lost-original-resource-manifest"
      );
      originalFiles++;
    }
    assert(originalFiles, "original-resource-scan-empty");
    report.retainedOriginalResourceFiles.push(originalFiles);
    for (const task of expected.tasks) {
      assert.equal(
        db.prepare("SELECT count(*) FROM original.todo_item WHERE title=?").pluck().get(task.title),
        0,
        "task-input-was-not-new"
      );
      const rows = db
        .prepare(
          "SELECT t.priority,t.tags,l.title list_title FROM todo_item t JOIN todo_group l ON l.id=t.group_id WHERE t.title=?"
        )
        .all(task.title);
      assert.equal(rows.length, 1, "missing-or-duplicated-task-input");
      assert.equal(rows[0].priority, task.priority);
      assert.equal(rows[0].list_title, "全库新增验收任务", "task-list-owner-differs");
      assert.deepEqual(JSON.parse(rows[0].tags), task.tags);
      report.expectedTasks++;
    }
    for (const title of expected.liveEvents) {
      assert.equal(
        db
          .prepare(
            "SELECT count(*) FROM calendar_event e JOIN calendar c ON c.id=e.calendar_id WHERE e.title=? AND c.title=? AND e.start_utc_ms=? AND e.end_utc_ms=?"
          )
          .pluck()
          .get(
            title,
            "全库新增验收日历",
            Date.parse("2026-12-01T10:00:00Z"),
            Date.parse("2026-12-01T11:00:00Z")
          ),
        1,
        "missing-or-changed-calendar-input"
      );
      report.expectedLiveEvents++;
    }
    for (const title of expected.deletedEvents) {
      assert.equal(
        db.prepare("SELECT count(*) FROM calendar_event WHERE title=?").pluck().get(title),
        0,
        "deleted-calendar-input-revived"
      );
      report.expectedDeletedEvents++;
    }
    const actual = new Map();
    for (const row of db
      .prepare(
        "SELECT d.document_id,c.content FROM contents c JOIN content_documents d ON d.content_id=c.id JOIN cards k ON k.content_id=c.id LEFT JOIN original.content_documents old ON old.document_id=d.document_id WHERE old.document_id IS NULL"
      )
      .iterate()) {
      const nodes = JSON.parse(row.content);
      assert(Array.isArray(nodes), "new-document-input-not-node-list");
      const value = nodes.map(text).join("");
      if (!expected.documents.some(input => input.text === value)) continue;
      assert(!actual.has(value), "duplicate-new-document-input");
      actual.set(value, row.document_id);
    }
    for (const input of expected.documents) {
      const document = actual.get(input.text);
      assert(document, "missing-new-document-input");
      assert(
        !db.prepare("SELECT 1 FROM original.content_documents WHERE document_id=?").get(document),
        "document-input-was-not-new"
      );
      assert(
        db
          .prepare("SELECT 1 FROM content_history_versions WHERE document_id=? LIMIT 1")
          .get(document),
        "new-document-has-no-history"
      );
      if (!side)
        documentInputs.push({ document, text: input.text, initialText: input.initialText });
      else
        assert(
          documentInputs.some(row => row.document === document && row.text === input.text),
          "new-document-identity-differs"
        );
      report.expectedDocuments++;
    }
  }
  const identicalMetadata = compareMetadata(metadata[0], metadata[1]);
  report.globalComparisons.completeLogicalRows = identicalMetadata.rows;
  report.globalComparisons.globalIdentityBindings = identicalMetadata.identities;
  compare(
    "SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events ORDER BY id",
    "rawEvents"
  );
  compare("SELECT id,manifest FROM resource_blobs ORDER BY id", "resourceManifests");
  compare("SELECT id,manifest FROM replica_publications ORDER BY id", "publicationGroups");
  const excluded = new Set(
    dbs[0]
      .prepare("SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL")
      .pluck()
      .all()
  );
  report.excludedResourceIds = excluded.size;
  const sourceFiles = new Map(
    dbs[0]
      .prepare("SELECT blob_id,file_path FROM resource_local_files")
      .all()
      .filter(row => !excluded.has(row.blob_id))
      .map(row => [row.blob_id, row.file_path])
  );
  const targetFiles = new Map(
    dbs[1]
      .prepare("SELECT blob_id,file_path FROM resource_local_files")
      .all()
      .map(row => [row.blob_id, row.file_path])
  );
  assert(
    sourceFiles.size > 0 &&
      isDeepStrictEqual([...sourceFiles.keys()].sort(), [...targetFiles.keys()].sort()),
    "resource-file-inventory-differs"
  );
  for (const [id, source] of sourceFiles) {
    const target = targetFiles.get(id),
      manifest = JSON.parse(
        dbs[0].prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id)
      );
    assert.equal(manifest.rootHash, id);
    verifyFile(source, manifest);
    verifyFile(target, manifest);
    assert.equal(sha(source), sha(target), "resource-original-bytes-differ");
    report.rawResourceFiles++;
    report.rawResourceBytes += manifest.size;
  }
} finally {
  for (const db of dbs) {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
  }
}
const requests = JSON.parse(fs.readFileSync(path.join(root, "requests.json"), "utf8"));
const streamedRequests = fs.readFileSync(path.join(root, "requests.jsonl"), "utf8").trimEnd();
assert(streamedRequests.length > 0, "request-evidence-stream-empty");
const requestStream = streamedRequests.split("\n").map(line => JSON.parse(line));
assert(
  requestStream.every(row => Number.isSafeInteger(row.at) && typeof row.phase === "string"),
  "request-evidence-correlation-missing"
);
assert.deepEqual(
  requestStream.map(({ method, path, status }) => ({ method, path, status })),
  requests,
  "request-evidence-stream-differs-from-terminal-records"
);
const coldStarts = fs
  .readFileSync(path.join(root, "activity.jsonl"), "utf8")
  .trimEnd()
  .split("\n")
  .map(line => JSON.parse(line))
  .filter(row => row.phase === "final-cold-start");
assert.equal(coldStarts.length, 1, "final-cold-evidence-boundary-missing");
const coldStart = coldStarts[0].requestCount;
assert(Number.isSafeInteger(coldStart) && coldStart >= 0 && coldStart <= requestStream.length);
assert(
  requestStream.slice(0, coldStart).every(row => row.phase !== "final-cold-start"),
  "final-cold-evidence-boundary-differs"
);
assert(
  requestStream.slice(coldStart).every(row => row.phase === "final-cold-start"),
  "final-cold-request-correlation-differs"
);
assert.equal(
  requestStream.slice(coldStart).filter(row => row.method === "PUT").length,
  0,
  "final-cold-object-republished"
);
report.requestStreamRows = requestStream.length;
report.finalColdPuts = 0;
const originalRelay = new Database(summary.originals[2], { readonly: true, fileMustExist: true });
try {
  const originalNames = new Set(originalRelay.prepare("SELECT name FROM objects").pluck().all());
  assert.equal(
    requests.filter(
      row =>
        row.method === "PUT" &&
        originalNames.has(decodeURIComponent(row.path.slice("/objects/".length)))
    ).length,
    0,
    "old-object-republished"
  );
} finally {
  originalRelay.close();
}
const inputFile = path.join(root, "expected-document-inputs.json");
fs.writeFileSync(inputFile, JSON.stringify(documentInputs, null, 2));
execFileSync(
  "python3",
  [
    path.join(__dirname, "physical.py"),
    ...files,
    path.join(root, "independent-physical-sql-audit.json"),
    process.argv[3],
    originals[1],
  ],
  { stdio: "inherit" }
);
execFileSync(
  process.execPath,
  [
    path.join(__dirname, "history.cjs"),
    ...files,
    root,
    process.argv[4],
    ...(constructed
      ? [
          "--scope-proof",
          path.join(root, "independent-physical-sql-audit.json"),
          "--constructed-library",
        ]
      : []),
    inputFile,
  ],
  { stdio: "inherit" }
);
assert(isDeepStrictEqual(allFiles.map(sha), before), "audit-modified-input-library");
report.passed = true;
report.oldObjectPuts = 0;
fs.writeFileSync(
  path.join(root, "independent-full-business-audit.json"),
  JSON.stringify(report, null, 2)
);
console.log(JSON.stringify(report));
