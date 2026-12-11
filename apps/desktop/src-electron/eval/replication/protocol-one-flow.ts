import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants, cpSync, createReadStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  recoverMainReplicaProfilePath,
  type ProfileAnchor,
} from "@tau/database-replication/main/profile-material";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { ReplicaStore } from "@tau/database-replication/store";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import {
  AutomaticReplicaSync,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { compileReplicationProfile, replicaMetadataPolicies } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import TodoGroupTable from "../../main/modules/tables/todo-group";
import TodoItemTable from "../../main/modules/tables/todo-item";
import CalendarTable from "../../main/modules/tables/calendar";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import PluginKvTable from "../../main/modules/tables/plugin-kv";
import OperationTable from "../../main/modules/tables/operation";
import CardTable from "../../main/modules/tables/card";
import ContentTable from "../../main/modules/tables/content";
import FlashcardTable from "../../main/modules/tables/flashcard";
import EbookTable from "../../main/modules/tables/ebook";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { createBody, ordinary } from "./table-reference-fixture";
import { prepareFlashcardQuestion } from "./flashcard-fixture";
import { createPluginRecordSdkHost } from "./plugin-record-sdk";

const databaseBytes = (db: Database.Database) =>
  Number(db.pragma("page_count", { simple: true })) *
  Number(db.pragma("page_size", { simple: true }));
const sha = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
async function fileSha(file: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

/** 环境门控的真实旧库验收；只接收普通准备已经产出的隔离目录。 */
export async function runProtocolOneFlow(directory: string, anchor: ProfileAnchor): Promise<void> {
  const preparedRoot = resolve(directory);
  assert(preparedRoot.includes("/output/replica-business/full-library-baseline/"));
  const root = join(preparedRoot, "protocol-one-remote", randomUUID());
  const sourceFile = join(root, "full-source.db"),
    targetFile = join(root, "receiver/main.db");
  mkdirSync(join(root, "receiver"), { recursive: true });
  cpSync(join(preparedRoot, "full-source.db"), sourceFile, { mode: constants.COPYFILE_FICLONE });
  const sourceResources = join(root, "source-resources");
  cpSync(join(preparedRoot, "resources"), sourceResources, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
  });
  writeFileSync(join(preparedRoot, "protocol-one-latest.json"), JSON.stringify({ root }) + "\n");
  const relay = await startLocalReplicaRelay({ database: join(root, "protocol-one-relay.db") });
  const lists: string[] = [],
    gets: { actor: string; name: string; ownUploadReadback: boolean }[] = [],
    puts: { actor: string; name: string; bytes: number }[] = [];
  const localChunks = new Map<string, Set<string>>([
    ["source", new Set()],
    ["receiver", new Set()],
  ]);
  let failNextEvent = false,
    injectedFailures = 0;
  const provider = (actor: string): ReplicaObjectProvider => {
    const transport = new LoopbackReplicaProvider(relay.url, relay.token);
    return {
      async get(name) {
        const chunk = /\/resources\/chunks\/([a-f0-9]{64})\.bin$/.exec(name)?.[1];
        gets.push({
          actor,
          name,
          ownUploadReadback:
            Boolean(chunk && localChunks.get(actor)?.has(chunk)) ||
            puts.some(item => item.actor === actor && item.name === name),
        });
        return transport.get(name);
      },
      async list(prefix, after) {
        lists.push(prefix);
        return transport.list(prefix, after);
      },
      async putImmutable(name, bytes) {
        puts.push({ actor, name, bytes: bytes.length });
        await transport.putImmutable(name, bytes);
        if (actor === "source" && failNextEvent && name.includes("/events/")) {
          failNextEvent = false;
          injectedFailures++;
          throw new Error("REPLICA_HTTP_503: committed response lost");
        }
      },
    };
  };
  const sourceProvider = provider("source"),
    targetProvider = provider("receiver");
  const databases: Database.Database[] = [],
    stores: ReplicaStore[] = [],
    syncs: AutomaticReplicaSync[] = [];
  const resourcePorts = new Map<ReplicaStore, ReplicaResourceFiles>();
  const businessCaches: CollaborationLocalStore[] = [];
  const pluginHosts: ReturnType<typeof createPluginRecordSdkHost>["host"][] = [];
  const openSource = async () => {
    const db = new Database(sourceFile);
    databases.push(db);
    const state = db
      .prepare("SELECT source_id,epoch,actor_id AS actor FROM replica_state WHERE id='main'")
      .get() as { source_id: string; epoch: string; actor: string };
    const configuration = { source: state.source_id, epoch: state.epoch, actor: state.actor };
    const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
    assert.deepEqual(audit.issues, []);
    const current = await compileReplicationProfile(
      readReplicationCatalog(db),
      { ...audit.policies, ...replicaMetadataPolicies },
      async bytes => sha(bytes)
    );
    assert.equal(configuration.source, anchor.sourceId);
    assert.equal(configuration.epoch, anchor.epoch);
    assert.equal(configuration.actor, anchor.actor);
    const path = await recoverMainReplicaProfilePath(db, anchor, current, SCHEMA_REVISION);
    const store = await ReplicaStore.open(
      new ReplicaDriver({}, db),
      configuration,
      audit.policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      { ...desktopMainReplicaStoreOptions(audit.policies), ...path }
    );
    stores.push(store);
    return { db, store, policies: audit.policies, path };
  };
  const makeSync = (
    store: ReplicaStore,
    port: ReplicaObjectProvider,
    resources: string,
    dataScope?: { profile: string; schemaRevision: number }
  ) => {
    const files = new ReplicaResourceFiles(store, resources, port, undefined, 8 * 1024 ** 3);
    resourcePorts.set(store, files);
    const sync = new AutomaticReplicaSync(
      store,
      port,
      SCHEMA_REVISION,
      undefined,
      (check, context) => files.sync(check, undefined, context),
      dataScope,
      undefined,
      undefined,
      undefined,
      {
        autoSyncEnabled: false,
        pollIntervalMs: 300_000,
        syncOnForeground: true,
        resourceDownloadMode: "on-demand",
      }
    );
    syncs.push(sync);
    return sync;
  };
  const report: Record<string, unknown> = {
    passed: false,
    protocolEpoch: 1,
    compatibleReadEpochs: [],
    source: sourceFile,
    target: targetFile,
  };
  const started = performance.now();
  const save = () =>
    writeFileSync(
      join(root, "protocol-one-flow.json"),
      JSON.stringify(
        {
          ...report,
          elapsedMs: performance.now() - started,
          peakRssKiB: process.resourceUsage().maxRSS,
        },
        null,
        2
      ) + "\n"
    );
  try {
    let source = await openSource();
    for (const row of source.db
      .prepare(
        "SELECT manifest FROM resource_blobs b JOIN resource_local_files f ON f.blob_id=b.id WHERE json_type(manifest,'$.chunks')='array'"
      )
      .all() as { manifest: string }[]) {
      for (const chunk of JSON.parse(row.manifest).chunks as { sha256: string }[])
        localChunks.get("source")!.add(chunk.sha256);
    }
    assert.equal(source.store.protocolEpoch, 1);
    assert.deepEqual(source.store.compatibleReadEpochs, []);
    let left = makeSync(source.store, sourceProvider, sourceResources, source.path.dataScope);
    await left.syncNow();
    const witnessCount = source.db
      .prepare(
        "SELECT count(*) FROM replica_rows WHERE hex(substr(COALESCE(materialized,baseline),1,4))='54570100'"
      )
      .pluck()
      .get();
    assert(
      BigInt(witnessCount as bigint) > 0n,
      "Physical witnesses must be native on first initialization"
    );
    assert.equal(
      source.db
        .prepare(
          "SELECT count(*) FROM replica_identity WHERE typeof(row_key)!='blob' OR hex(substr(row_key,1,2))!='B102'"
        )
        .pluck()
        .get(),
      0n
    );
    report.baseline = {
      sourceBytes: databaseBytes(source.db),
      physicalWitnesses: String(witnessCount),
      compactIdentity: true,
      dbstat: source.db
        .prepare("SELECT name,sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY name")
        .safeIntegers(false)
        .all(),
    };
    report.phase = "empty-join";
    save();
    const target = new Database(targetFile);
    databases.push(target);
    initializeReplicaMainSchema(target, "protocol-one-empty-receiver");
    const targetProfile = await compileReplicationProfile(
      readReplicationCatalog(target),
      { ...source.policies, ...replicaMetadataPolicies },
      async bytes => sha(bytes)
    );
    const origin = {
      ...source.path.dataScope,
      sourceId: source.store.configuration.source,
      epoch: source.store.configuration.epoch,
      profileHash: source.path.dataScope.profile,
    };
    const checkpoint = await readReplicaJoinSource(
      targetProvider,
      origin,
      targetProfile,
      SCHEMA_REVISION,
      1,
      undefined,
      []
    );
    assert(
      !("rollup" in checkpoint),
      "Fresh unpublished source must start with its first checkpoint"
    );
    let received = await ReplicaStore.open(
      new ReplicaDriver({}, target),
      { ...source.store.configuration, actor: "protocol-one-empty-receiver" },
      source.policies,
      checkpoint,
      undefined,
      desktopReplicaCodecs,
      desktopMainReplicaStoreOptions(source.policies)
    );
    stores.push(received);
    let right = makeSync(
      received,
      targetProvider,
      join(root, "receiver/resources"),
      source.path.dataScope
    );
    await right.syncNow();
    const remoteChunkGets = () =>
      gets.filter(item => item.name.includes("/resources/chunks/") && !item.ownUploadReadback);
    assert.equal(
      remoteChunkGets().length,
      0,
      "Default on-demand join must not fetch remote resource chunks"
    );
    assert.equal(right.status.resources?.pending, 0);
    const activityTime = Date.now(),
      activityYear = new Date(activityTime).getFullYear(),
      activityDate = new Date(activityTime).toLocaleDateString("sv-SE"),
      daily = (store: ReplicaStore) =>
        store.write(db => OperationTable.getOperationDailyCounts(db, activityYear)),
      countToday = (store: ReplicaStore) =>
        daily(store).find(day => day.time === activityDate)?.count ?? 0,
      sharedActivityBase = countToday(received);
    const originalResources = source.db
      .prepare(
        "SELECT b.id,f.file_path FROM resource_blobs b JOIN resource_local_files f ON f.blob_id=b.id WHERE json_type(b.manifest,'$.chunks')='array' AND b.id NOT IN(SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL) ORDER BY b.id"
      )
      .all() as { id: string; file_path: string }[];
    assert(originalResources.length > 0, "The real attachment audit must not be empty");
    const originals = new Map<string, string>();
    for (const resource of originalResources)
      originals.set(resource.id, await fileSha(resource.file_path));
    report.phase = "incremental";
    report.join = {
      rows: received.checkpointSource().rowCount,
      receiverBytes: databaseBytes(target),
    };
    save();
    const queue = () =>
      JSON.stringify({
        events: source.db
          .prepare("SELECT id,hex(payload) FROM replica_events ORDER BY id")
          .raw()
          .all(),
        outbox: source.db
          .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
          .pluck()
          .all(),
        state: source.db
          .prepare("SELECT CAST(next_sequence AS TEXT),CAST(lamport AS TEXT) FROM replica_state")
          .raw()
          .all(),
      });
    const before = queue();
    source.db.exec(
      "CREATE TEMP TABLE rollback_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE rollback_child(parent INTEGER REFERENCES rollback_parent(id) DEFERRABLE INITIALLY DEFERRED)"
    );
    assert.throws(
      () =>
        source.store.write(db => {
          TodoGroupTable.createGroup(ordinary(db), { title: "must rollback" });
          db.exec("INSERT INTO rollback_child VALUES(-1)");
        }),
      /FOREIGN KEY/
    );
    assert.equal(queue(), before);
    assert.equal(
      source.db
        .prepare("SELECT count(*) FROM todo_group WHERE title='must rollback'")
        .pluck()
        .get(),
      0n
    );
    source.db.exec("DROP TABLE rollback_child;DROP TABLE rollback_parent");
    const pluginId = "acceptance." + sha(root).slice(0, 16),
      value = JSON.stringify({ text: "界".repeat(800_000) });
    assert(Buffer.byteLength(value) > 2 * 1024 ** 2);
    source.store.write(connection => {
      const db = ordinary(connection);
      const group = TodoGroupTable.createGroup(db, { title: "protocol one acceptance" });
      assert(group);
      TodoItemTable.createItem(db, { groupId: group.id, title: "incremental task" });
      const calendar = CalendarTable.createCalendar(db, {
        title: "protocol one calendar",
        color: "orange",
        descriptionContentId: 0,
        archived: false,
        pinned: false,
        visible: true,
        orderIndex: 1024,
      });
      CalendarEventTable.createEvent(db, {
        calendarId: calendar.id,
        title: "incremental calendar",
        detailContentId: 0,
        startDate: Date.UTC(2026, 11, 11),
        endDate: null,
        startTime: null,
        endTime: null,
        color: null,
        allDay: true,
      });
      PluginKvTable.set(db, {
        databaseName: "full-source",
        pluginId,
        key: "small",
        value: JSON.stringify({ enabled: true }),
      });
      PluginKvTable.set(db, { databaseName: "full-source", pluginId, key: "large", value });
    });
    const question = await prepareFlashcardQuestion("protocol one rich question");
    const businessWrites: { actor: string; durationMs: number }[] = [];
    const newAssets: { id: string; sha256: string }[] = [];
    for (const [store, actor] of [
      [source.store, "source"],
      [received, "receiver"],
    ] as const) {
      const files = resourcePorts.get(store)!;
      const assetPath = join(root, `${actor}-new-book.txt`);
      const asset = Buffer.from(`第一章\n${actor} 原件\n`.repeat(24000));
      writeFileSync(assetPath, asset);
      const reference = await files.importFile(assetPath);
      const manifest = JSON.parse(
        store.driver.db
          .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
          .pluck()
          .get(reference.slice("tau-resource:".length)) as string
      ) as { chunks: { sha256: string }[] };
      for (const chunk of manifest.chunks) localChunks.get(actor)!.add(chunk.sha256);
      newAssets.push({ id: reference.slice("tau-resource:".length), sha256: sha(asset) });
      const contentId = await createBody(store, `protocol one ${actor} card`);
      const db = ordinary(managedReplicaDatabase(store));
      const began = performance.now();
      db.transaction(() => {
        CardTable.buildCardFromContent(db, contentId);
        ContentTable.releaseDeferred(db, contentId);
        const deck = FlashcardTable.createDeck(db, { name: `protocol one ${actor} deck` });
        FlashcardTable.createFlashcard(db, {
          deckId: deck.id,
          type: "qa",
          ...question,
          data: { answer: actor },
        });
        EbookTable.createEbook(db, {
          format: "txt",
          isLocal: true,
          fileName: `${actor}.txt`,
          filePath: reference,
          remoteUrl: "",
          title: `protocol one ${actor} book`,
          tags: [],
        });
      })();
      businessWrites.push({ actor, durationMs: performance.now() - began });
      const state = db
        .prepare(
          "SELECT d.document_id,s.state_hash FROM content_documents d JOIN content_document_states s USING(content_id) WHERE content_id=?"
        )
        .get(contentId) as { document_id: string; state_hash: string };
      const cache = new CollaborationLocalStore(join(root, `${actor}-history`));
      businessCaches.push(cache);
      captureLibraryHistory(db, cache, state.document_id, false, undefined, {
        contentId,
        stateHash: state.state_hash,
      });
      assert(
        new HistoryResourceSets(db).prepare(state.document_id),
        "New card history must be sealed before publication"
      );
      const sdk = createPluginRecordSdkHost(
        db,
        { databaseName: basename(store.driver.db.name), pluginId },
        "acceptance",
        { version: 1 }
      );
      pluginHosts.push(sdk.host);
      await sdk.host.enable(pluginId);
      await sdk.context().records.insert("acceptance", { actor, attachment: reference });
    }
    const activityBase = countToday(source.store) + countToday(received) - sharedActivityBase;
    for (const [store, ids] of [
      [source.store, [1, 2, 2]],
      [received, [1, 3, 4, 4]],
    ] as const) {
      store.write(db => {
        for (const id of ids)
          OperationTable.insertOperation(
            db,
            "replica-acceptance-activity",
            "update",
            id,
            activityTime
          );
      });
      daily(store);
    }
    failNextEvent = true;
    await assert.rejects(left.syncNow(), /503/);
    assert.equal(injectedFailures, 1);
    await left.syncNow();
    await right.syncNow();
    const remote = target
      .prepare("SELECT value FROM plugin_kv WHERE plugin_id=? AND key='large'")
      .pluck()
      .get(pluginId);
    assert.equal(typeof remote, "string");
    assert.equal(sha(String(remote)), sha(value));
    assert.equal(
      target.prepare("SELECT count(*) FROM todo_item WHERE title='incremental task'").pluck().get(),
      1n
    );
    assert.equal(
      target
        .prepare("SELECT count(*) FROM calendar_event WHERE title='incremental calendar'")
        .pluck()
        .get(),
      1n
    );
    assert.equal(
      target
        .prepare("SELECT value FROM plugin_kv WHERE plugin_id=? AND key='small'")
        .pluck()
        .get(pluginId),
      JSON.stringify({ enabled: true })
    );
    for (let round = 0; round < 3; round++) {
      await left.syncNow();
      await right.syncNow();
    }
    assert.equal(
      remoteChunkGets().length,
      0,
      "Background convergence must leave remote originals lazy"
    );
    for (const db of [source.db, target]) {
      assert.equal(
        db
          .prepare("SELECT count(*) FROM flashcard_decks WHERE name LIKE 'protocol one % deck'")
          .pluck()
          .get(),
        2n
      );
      assert.equal(
        db
          .prepare("SELECT count(*) FROM ebooks WHERE title LIKE 'protocol one % book'")
          .pluck()
          .get(),
        2n
      );
      assert.equal(
        db.prepare("SELECT count(*) FROM plugin_records WHERE plugin_id=?").pluck().get(pluginId),
        2n
      );
    }
    report.phase = "foreground-original-audit";
    save();
    let originalBytes = 0;
    const receiverFiles = resourcePorts.get(received)!;
    const originalsToVerify = [
      ...originals,
      ...newAssets.map(item => [item.id, item.sha256] as const),
    ];
    for (let offset = 0; offset < originalsToVerify.length; offset += 8) {
      await Promise.all(
        originalsToVerify.slice(offset, offset + 8).map(async ([id, expected]) => {
          const path = await receiverFiles.resolve(`tau-resource:${id}`);
          assert(path, `Missing foreground original ${id}`);
          assert.equal(await fileSha(path), expected, `Original byte mismatch ${id}`);
          originalBytes += statSync(path).size;
        })
      );
    }
    report.attachments = {
      baselineOriginals: originals.size,
      newOriginals: newAssets.length,
      verifiedBytes: originalBytes,
      byteDifferences: 0,
      backgroundRemoteChunkGets: 0,
      foregroundChunkGets: remoteChunkGets().length,
    };
    report.newBusiness = {
      actors: ["source", "receiver"],
      cards: 2,
      flashcards: 2,
      ebooks: 2,
      pluginRecords: 2,
      hotWrites: businessWrites,
    };
    const sourceCount = countToday(source.store),
      targetCount = countToday(received);
    assert.equal(sourceCount, activityBase + 2 + 3);
    assert.equal(targetCount, sourceCount);
    const localActivities = (db: Database.Database) =>
      db
        .prepare(
          "SELECT operation_id FROM operation WHERE operation_content_type='replica-acceptance-activity' ORDER BY id"
        )
        .pluck()
        .all()
        .map(Number);
    assert.deepEqual(localActivities(source.db), [1, 2, 2]);
    assert.deepEqual(localActivities(target), [1, 3, 4, 4]);
    report.heatmap = {
      date: activityDate,
      base: activityBase,
      sourceAdded: 2,
      targetAdded: 3,
      sourceCount,
      targetCount,
      detailsLocal: true,
    };
    assert(lists.every(prefix => !/epoch-[23](?:\/|$)/.test(prefix)));
    assert(puts.some(item => item.name.includes("/fields/")));
    report.incremental = {
      largeFieldBytes: Buffer.byteLength(value),
      largeFieldSha256: sha(value),
      task: true,
      calendar: true,
      pluginKv: true,
      foreignKeyRollbackPreservedQueue: true,
      committedResponseLost503: injectedFailures,
    };
    report.compact = {
      sourceBytes: databaseBytes(source.db),
      receiverBytes: databaseBytes(target),
      logicalRows: source.db
        .prepare(
          "SELECT count(*) FROM replica_rows WHERE COALESCE(materialized,baseline)IS NOT NULL"
        )
        .pluck()
        .get()
        ?.toString(),
      physicalWitnesses: source.db
        .prepare(
          "SELECT count(*) FROM replica_rows WHERE hex(substr(COALESCE(materialized,baseline),1,4))='54570100'"
        )
        .pluck()
        .get()
        ?.toString(),
      identityBytes: source.db
        .prepare("SELECT sum(length(row_key)) FROM replica_identity")
        .pluck()
        .get()
        ?.toString(),
      fieldObjects: source.db
        .prepare("SELECT count(*) FROM replica_field_objects")
        .pluck()
        .get()
        ?.toString(),
    };
    report.phase = "cold-reopen";
    save();
    await left.stop();
    await right.stop();
    source.store.close();
    received.close();
    for (const db of databases) if (db.open) db.close();
    const coldStart = puts.length;
    source = await openSource();
    const cold = new Database(targetFile);
    databases.push(cold);
    received = await ReplicaStore.open(
      new ReplicaDriver({}, cold),
      { ...source.store.configuration, actor: "protocol-one-empty-receiver" },
      source.policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      desktopMainReplicaStoreOptions(source.policies)
    );
    stores.push(received);
    left = makeSync(source.store, sourceProvider, sourceResources, source.path.dataScope);
    right = makeSync(
      received,
      targetProvider,
      join(root, "receiver/resources"),
      source.path.dataScope
    );
    await left.syncNow();
    await right.syncNow();
    assert.equal(
      puts.length - coldStart,
      0,
      "Cold reopen must issue zero PUT, including watermarks and field objects"
    );
    report.coldPuts = 0;
    report.ghostEpochScans = 0;
    report.listCalls = lists.length;
    report.puts = {
      source: puts.filter(item => item.actor === "source").length,
      receiver: puts.filter(item => item.actor === "receiver").length,
      bytes: puts.reduce((sum, item) => sum + item.bytes, 0),
    };
    await left.stop();
    await right.stop();
    source.store.close();
    received.close();
    for (const db of databases) if (db.open) db.close();
    report.finalFileBytes = {
      source: statSync(sourceFile).size,
      receiver: statSync(targetFile).size,
    };
    report.phase = "complete";
    report.passed = true;
    save();
    const summary = {
      passed: true,
      largeFieldExpected: true,
      receiverDailyActorWrite: { date: activityDate },
      sourceUnchanged: true,
      source: sourceFile,
      target: targetFile,
      sourceSha256: await fileSha(sourceFile),
      received: {
        puts: puts.filter(item => item.actor === "receiver").length,
        dataPuts: puts.filter(
          item => item.actor === "receiver" && /\/(events|fields|checkpoints)\//.test(item.name)
        ).length,
        coldPuts: 0,
      },
    };
    writeFileSync(join(root, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  } finally {
    for (const host of pluginHosts) await host.dispose();
    for (const cache of businessCaches) if (cache.db.open) cache.db.close();
    for (const sync of syncs.reverse()) await sync.stop().catch(() => undefined);
    for (const store of stores.reverse()) if (store.driver.db.open) store.close();
    for (const db of databases.reverse()) if (db.open) db.close();
    await relay.close();
    save();
  }
}
