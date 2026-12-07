// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve, join, basename } from "node:path";
import { execFileSync } from "node:child_process";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { readReplicaPairing } from "@tau/database-replication/registration";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ensureMainSchema } from "../../main/modules/main-schema";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { createBody, ordinary } from "./table-reference-fixture";
import { createPluginRecordSdkHost } from "./plugin-record-sdk";
import {
  pluginVersionCollection,
  pluginVersionStorage,
} from "../../../../mobile/validation/host/plugin-version-fixture";
import CardTable from "../../main/modules/tables/card";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import type { PluginRecord, PluginRecordData } from "@tau/plugins";

interface Report {
  status: string;
  cardId?: number;
  error?: string;
}
interface ExpectedRecord {
  id: string;
  text: string;
  target: { kind: "card"; id: string };
  literal: { kind: "card"; id: string };
}

it.runIf(process.env.TAU_PLUGIN_SDK_APP === "1")(
  "实际移动插件宿主无插件及旧版接收、拒写、迁移失败重试后，与桌面SDK保持声明引用和双向写入",
  async () => {
    const simulator = process.env.TAU_PLUGIN_SDK_SIMULATOR;
    if (!simulator) throw new Error("A dedicated simulator must be supplied");
    const resume = process.env.TAU_PLUGIN_SDK_RESUME;
    if (resume && !/^[a-f0-9]{8}$/.test(resume)) throw new Error("Invalid preserved SDK case");
    const run = resume ?? randomUUID().replaceAll("-", "").slice(0, 8);
    const directory = resolve("../../output/replica-business/plugin-sdk-application", run);
    mkdirSync(directory, { recursive: true });
    const pluginId = `validation.sdk.${run}`;
    const id = `capacity-${run}`,
      name = `${id}.db`;
    const sourceFile = join(directory, "source.db");
    const db = new Database(sourceFile);
    ensureMainSchema(db);
    const identity = ContentIdentityTable.establishBaseline(db);
    const namespace = resume
      ? (db
          .prepare(
            "SELECT source_id AS source,epoch,actor_id AS actor FROM replica_state WHERE id='main'"
          )
          .get() as { source: string; epoch: string; actor: string })
      : { source: identity.sourceId, epoch: randomUUID(), actor: randomUUID() };
    if (resume) {
      expect(namespace.source).toBe(identity.sourceId);
      expect(db.prepare("SELECT count(*) FROM cards").pluck().get()).toBe(1);
      expect(db.prepare("SELECT count(*) FROM plugin_records").pluck().get()).toBe(0);
      const previous = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
      expect(previous.simulator).toBe(simulator);
      expect(previous.pluginId).toBe(pluginId);
      writeFileSync(
        join(directory, "resumed-pre-sdk-pairing.json"),
        JSON.stringify({
          originalSourceAndRelayRetained: true,
          originalPairingRetried: true,
          at: Date.now(),
        })
      );
    }
    const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
    expect(audit.issues).toEqual([]);
    const store = await ReplicaStore.open(
      new ReplicaDriver({}, db),
      namespace,
      audit.policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...mainReplicaStoreOptions(audit.policies, { content: contentReplicaProjection }),
        initialization: resume ? "resume" : "create",
      }
    );
    store.write(db => rememberMainReplicaProfile(db, store.profile));
    const managed = ordinary(managedReplicaDatabase(store));
    const cache = new CollaborationLocalStore(join(directory, "source-cache"));
    const card = async (text: string) => {
      const contentId = await createBody(store, text);
      const row = CardTable.buildCardFromContent(managed, contentId);
      const document = managed
        .prepare(
          "SELECT d.document_id,s.state_hash FROM content_documents d JOIN content_document_states s USING(content_id) WHERE d.content_id=?"
        )
        .get(contentId) as { document_id: string; state_hash: string };
      captureLibraryHistory(managed, cache, document.document_id, false, undefined, {
        contentId,
        stateHash: document.state_hash,
      });
      expect(new HistoryResourceSets(managed).prepare(document.document_id)).toBe(true);
      store.reconcile();
      return row;
    };
    if (!resume) {
      await card(`SDK起点正文 ${pluginId}`);
      await db.backup(join(directory, "before.db"));
    }
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const objects = new Database(join(directory, "relay.db"), {
      readonly: true,
      fileMustExist: true,
    });
    const reports: Report[] = [];
    let phase = "waiting",
      offline = false;
    let expected: ExpectedRecord[] = [];
    const origin = "http://127.0.0.1:63997/";
    const pairing = JSON.stringify({
      format: "tau-replica-pairing",
      version: 1,
      sourceId: namespace.source,
      epoch: namespace.epoch,
      profileHash: store.profile.hash,
      schemaRevision: SCHEMA_REVISION,
      dataScope: { schemaRevision: SCHEMA_REVISION, profile: store.profile.hash },
    });
    readReplicaPairing(pairing);
    const bytes = readFileSync(resolve("../../output/replica-business/physical-ios/bytes.zip"));
    writeFileSync(
      join(directory, "sources.json"),
      JSON.stringify([
        {
          id: "validation.replica-bytes",
          version: "1.0.1",
          url: `${origin}bytes.zip`,
          size: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      ])
    );
    const fixture = {
      id,
      name,
      pairing,
      providerUrl: origin,
      minimumCards: 1,
      minimumLogicalRows: store.logicalRows().length,
      exercise: false,
    };
    writeFileSync(
      join(directory, "fixture.json"),
      JSON.stringify(
        {
          ...fixture,
          pluginId,
          simulator,
          scope:
            "actual iOS simulator AppShell and SDK; constructed business data; not a full real-user library or physical phone",
        },
        null,
        2
      )
    );
    const http = createServer((request, response) => {
      void (async () => {
        response.setHeader("access-control-allow-origin", "*");
        response.setHeader("access-control-allow-methods", "GET,HEAD,PUT,POST,OPTIONS");
        response.setHeader("access-control-allow-headers", "content-type");
        if (request.method === "OPTIONS") {
          response.writeHead(204);
          response.end();
          return;
        }
        const url = new URL(request.url ?? "/", origin);
        const json = (value: unknown, status = 200) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(value));
        };
        if (url.pathname === "/bytes.zip") {
          response.writeHead(200, { "content-type": "application/zip" });
          response.end(bytes);
          return;
        }
        if (url.pathname === "/validation/full-library") {
          json(fixture);
          return;
        }
        if (url.pathname === "/validation/plugin-sdk") {
          json({ phase, pluginId, records: expected });
          return;
        }
        if (url.pathname.startsWith("/validation/report/")) {
          let raw = "";
          for await (const part of request) {
            raw += String(part);
            if (raw.length > 1024 * 1024) throw new Error("report too large");
          }
          const value = JSON.parse(raw) as Report;
          reports.push(value);
          appendFileSync(
            join(directory, "reports.jsonl"),
            JSON.stringify({ ...value, at: Date.now() }) + "\n"
          );
          json({ accepted: true });
          return;
        }
        if (
          url.pathname === "/objects" ||
          url.pathname.startsWith("/objects/") ||
          url.pathname === "/changes"
        ) {
          if (offline) {
            json({ offline: true }, 503);
            return;
          }
          if (url.pathname === "/objects" && request.method === "GET") {
            const prefix = url.searchParams.get("prefix") ?? "";
            json(
              objects
                .prepare(
                  "SELECT name,name AS path,length(bytes) AS size FROM objects WHERE substr(name,1,length(?))=? ORDER BY name"
                )
                .all(prefix, prefix)
            );
            return;
          }
          if (url.pathname.startsWith("/objects/") && request.method === "HEAD") {
            const name = decodeURIComponent(url.pathname.slice("/objects/".length));
            response.writeHead(
              objects.prepare("SELECT 1 FROM objects WHERE name=?").get(name) ? 200 : 404
            );
            response.end();
            return;
          }
          const parts: Buffer[] = [];
          for await (const part of request) parts.push(Buffer.from(part));
          const remote = await fetch(relay.url + request.url, {
            method: request.method,
            headers: { authorization: `Bearer ${relay.token}` },
            ...(request.method === "PUT" ? { body: Buffer.concat(parts) } : {}),
          });
          response.writeHead(remote.status, {
            "content-type": remote.headers.get("content-type") ?? "application/octet-stream",
          });
          response.end(Buffer.from(await remote.arrayBuffer()));
          return;
        }
        json({ missing: true }, 404);
      })().catch(error => {
        response.statusCode = 500;
        response.end(
          JSON.stringify({ error: error instanceof Error ? error.message : String(error) })
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(63997, "127.0.0.1", resolve);
    });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    const sync = new AutomaticReplicaSync(store, provider, SCHEMA_REVISION, 600000);
    const hosts: ReturnType<typeof createPluginRecordSdkHost>[] = [];
    const sourceScope = { databaseName: basename(sourceFile, ".db"), pluginId };
    const host = (version: 1 | 2) => {
      const value = createPluginRecordSdkHost(
        managed,
        sourceScope,
        pluginVersionCollection,
        pluginVersionStorage({ version })
      );
      hosts.push(value);
      return value;
    };
    const wait = async (status: string, timeout = 180000) => {
      await vi.waitFor(
        () => {
          expect(
            reports.some(report => report.status === status || report.status === "failed")
          ).toBe(true);
        },
        { timeout, interval: 100 }
      );
      if (reports.some(report => report.status === "failed"))
        throw new Error("SDK application reported a failure; original report retained");
      writeFileSync(
        join(directory, "progress.json"),
        JSON.stringify({ status, phase, at: Date.now() })
      );
      return reports.find(report => report.status === status)!;
    };
    const set = (value: string) => {
      phase = value;
    };
    const container = () =>
      execFileSync(
        "xcrun",
        ["simctl", "get_app_container", simulator, "com.txiong.tau-replica-acceptance", "data"],
        { encoding: "utf8", cwd: resolve("../..") }
      ).trim();
    const nativeFile = () => {
      const base = join(
        container(),
        "Library/Application Support/com.txiong.tau-replica-acceptance/.editor/replica-libraries",
        name
      );
      const files = readdirSync(base, { recursive: true }).filter(
        (file): file is string => typeof file === "string" && file.endsWith("data.db")
      );
      const matches = files
        .map(file => join(base, file))
        .filter(file => {
          const read = new Database(file, { readonly: true, fileMustExist: true });
          try {
            return !!read.prepare("SELECT 1 FROM sqlite_schema WHERE name='replica_state'").get();
          } finally {
            read.close();
          }
        });
      expect(matches).toHaveLength(1);
      return matches[0]!;
    };
    const snapshot = async (label: string) => {
      const file = join(directory, `${label}-native.db`);
      const read = new Database(nativeFile(), { readonly: true, fileMustExist: true });
      try {
        await read.backup(file);
      } finally {
        read.close();
      }
      await db.backup(join(directory, `${label}-source.db`));
      return new Database(file, { readonly: true, fileMustExist: true });
    };
    const rows = (read: Database.Database) =>
      read
        .prepare(
          "SELECT id,data,storage_contract FROM plugin_records WHERE plugin_id=? ORDER BY id"
        )
        .all(pluginId) as { id: string; data: string; storage_contract: string }[];
    const state = (read: Database.Database) => ({
      events: read.prepare("SELECT id,payload FROM replica_events ORDER BY id").all(),
      records: rows(read),
      recovery: read.prepare("SELECT id FROM local_recovery_records ORDER BY id").all(),
    });
    const receiveRecords = (check: (records: ReturnType<typeof rows>) => void) =>
      vi.waitFor(
        async () => {
          await sync.flush();
          check(rows(db));
        },
        { timeout: 180000, interval: 100 }
      );
    const receiveNative = (check: (records: ReturnType<typeof rows>) => void) =>
      vi.waitFor(
        async () => {
          await sync.flush();
          const read = new Database(nativeFile(), { readonly: true, fileMustExist: true });
          try {
            read.exec("BEGIN");
            check(rows(read));
            expect(read.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
              0
            );
            expect(
              read.prepare("SELECT count(*) FROM replica_publication_pending").pluck().get()
            ).toBe(0);
            expect(read.prepare("SELECT id FROM replica_events ORDER BY id").all()).toEqual(
              db.prepare("SELECT id FROM replica_events ORDER BY id").all()
            );
          } finally {
            read.close();
          }
        },
        { timeout: 180000, interval: 100 }
      );
    try {
      await sync.start();
      await sync.flush();
      writeFileSync(
        resolve("../../output/replica-business/plugin-sdk-application-ready.json"),
        JSON.stringify(
          {
            directory,
            simulator,
            origin,
            fixture,
            sources: join(directory, "sources.json"),
            sourceProfile: store.profile.hash,
          },
          null,
          2
        )
      );
      console.info("SDK application fixture ready", directory);
      await wait("sdk-ready", 600000);
      await sync.stop();
      offline = true;
      set("native-card");
      const nativeCreated = await wait("sdk-native-card");
      const sourceCard = await card(`SDK桌面并发卡片 ${pluginId}`);
      expect(nativeCreated.cardId).toBe(sourceCard.id);
      const source = host(1);
      await source.host.enable(pluginId);
      const originals: PluginRecord[] = [];
      for (const text of ["SDK原值一", "SDK原值二"])
        originals.push(
          await source.context().records.insert(pluginVersionCollection, {
            opaqueOld: text,
            target: { kind: "card", id: String(sourceCard.id) },
            literal: { kind: "card", id: String(sourceCard.id) },
          })
        );
      offline = false;
      await sync.start();
      await sync.flush();
      set("uninstalled");
      await wait("sdk-uninstalled-received");
      await receiveNative(records => {
        expect(records.map(row => row.id)).toEqual(originals.map(row => row.id).sort());
        for (const row of records)
          expect(JSON.parse(row.data).opaqueOld).toBe(
            originals.find(original => original.id === row.id)?.data.opaqueOld
          );
      });
      const absent = await snapshot("uninstalled");
      let mapped: number;
      try {
        expect(rows(absent)).toHaveLength(originals.length);
        mapped = Number(
          absent
            .prepare(
              "SELECT k.id FROM cards k JOIN contents c ON c.id=k.content_id WHERE instr(c.content,?)>0"
            )
            .pluck()
            .get(`SDK桌面并发卡片 ${pluginId}`)
        );
        expect(mapped).not.toBe(sourceCard.id);
        expected = originals.map(row => ({
          id: row.id,
          text: String(row.data.opaqueOld),
          target: { kind: "card", id: String(mapped) },
          literal: { kind: "card", id: String(sourceCard.id) },
        }));
      } finally {
        absent.close();
      }
      set("legacy");
      await wait("sdk-legacy-denied");
      const legacy = await snapshot("legacy");
      let beforeDisabled: ReturnType<typeof state>;
      try {
        beforeDisabled = state(legacy);
        const initial = new Database(join(directory, "uninstalled-native.db"), { readonly: true });
        try {
          expect(beforeDisabled).toEqual(state(initial));
        } finally {
          initial.close();
        }
      } finally {
        legacy.close();
      }
      set("disabled");
      await wait("sdk-disabled");
      for (const row of originals)
        await source
          .context()
          .records.update(
            pluginVersionCollection,
            row.id,
            { ...row.data, opaqueOld: `SDK停用期间 ${row.id}` },
            { expectedRevision: row.revision }
          );
      await sync.flush();
      expected = expected.map(row => ({ ...row, text: `SDK停用期间 ${row.id}` }));
      set("disabled-received");
      await wait("sdk-disabled-received");
      await receiveNative(records => {
        expect(records).toHaveLength(originals.length);
        for (const row of records)
          expect(JSON.parse(row.data).opaqueOld).toBe(`SDK停用期间 ${row.id}`);
      });
      const disabled = await snapshot("disabled");
      let beforeMigration: ReturnType<typeof state>;
      try {
        beforeMigration = state(disabled);
      } finally {
        disabled.close();
      }
      set("migrate-fail");
      await wait("sdk-migration-refused");
      const rejected = await snapshot("rejected");
      try {
        expect(state(rejected)).toEqual(beforeMigration);
      } finally {
        rejected.close();
      }
      set("migrate");
      await wait("sdk-migrated");
      await receiveRecords(records => {
        expect(records).toHaveLength(originals.length);
        for (const row of records) {
          expect(JSON.parse(row.storage_contract).version).toBe(2);
          expect(JSON.parse(row.data).renamed).toBe(`SDK停用期间 ${row.id}`);
        }
      });
      const upgraded = await snapshot("upgraded");
      try {
        expect(rows(upgraded).every(row => JSON.parse(row.storage_contract).version === 2)).toBe(
          true
        );
        expect(upgraded.prepare("SELECT count(*) FROM local_recovery_records").pluck().get()).toBe(
          beforeMigration.recovery.length + originals.length
        );
      } finally {
        upgraded.close();
      }
      const received = await source
        .context()
        .records.get(pluginVersionCollection, originals[0]!.id);
      if (!received) throw new Error("upgraded record absent on source");
      await expect(
        source
          .context()
          .records.update(
            pluginVersionCollection,
            received.id,
            { opaqueOld: "downgrade" },
            { expectedRevision: received.revision }
          )
      ).rejects.toThrow("插件存储声明已变化");
      set("mobile-write");
      await wait("sdk-mobile-written");
      await receiveRecords(records => {
        for (const row of records)
          expect(JSON.parse(row.data).renamed).toBe(`SDK移动新版 ${row.id}`);
      });
      await source.host.disable(pluginId);
      const current = host(2);
      await current.host.enable(pluginId);
      for (const original of originals) {
        const row = await current.context().records.get(pluginVersionCollection, original.id);
        expect(row?.data.renamed).toBe(`SDK移动新版 ${original.id}`);
        if (!row) throw new Error("mobile SDK write absent on source");
        await current
          .context()
          .records.update(
            pluginVersionCollection,
            row.id,
            { ...row.data, renamed: `SDK桌面新版 ${row.id}` } as PluginRecordData,
            { expectedRevision: row.revision }
          );
      }
      await sync.flush();
      expected = expected.map(row => ({ ...row, text: `SDK桌面新版 ${row.id}` }));
      set("source-write");
      await wait("sdk-complete");
      await receiveNative(records => {
        expect(records).toHaveLength(originals.length);
        for (const row of records)
          expect(JSON.parse(row.data).renamed).toBe(`SDK桌面新版 ${row.id}`);
      });
      const final = await snapshot("final");
      try {
        expect(final.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(final.pragma("foreign_key_check")).toEqual([]);
      } finally {
        final.close();
      }
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            passed: true,
            directory,
            simulator,
            pluginId,
            records: originals.length,
            native: join(directory, "final-native.db"),
            source: join(directory, "final-source.db"),
            independentAuditPending: true,
            allMainPolicies: true,
            physicalPhone: false,
            fullRealUserLibrary: false,
          },
          null,
          2
        )
      );
    } finally {
      for (const item of hosts) await item.host.dispose();
      await sync.stop();
      await new Promise<void>(resolve => http.close(() => resolve()));
      objects.close();
      await relay.close();
      cache.db.close();
      if (db.open) store.close();
    }
  },
  1800000
);
