// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import type Database from "better-sqlite3";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import WebLinkTable from "../../main/modules/tables/web-link";
import WebClipTable from "../../main/modules/tables/web-clip";
import CardTable from "../../main/modules/tables/card";
import EntityLineageTable from "../../main/modules/tables/entity-lineage";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import {
  openBusinessBrowserFixture,
  createBusinessBrowserServer,
  sourceFileHash,
} from "./business-browser-fixture";
import { webLineagePolicies } from "./web-lineage-fixture";
import type {} from "../../../../mobile/validation/replication/business-entry";

const logical = (db: Database.Database) =>
  db
    .prepare(
      "SELECT row_key,COALESCE(materialized,baseline) value FROM replica_rows ORDER BY row_key"
    )
    .all();

it.runIf(process.env.TAU_WEB_LINEAGE_BROWSER === "1")(
  "网页剪藏及弱谱系在真实副本双向重映射，同号创建和历史缺失目标不会串绑，失败与重开后收敛",
  async () => {
    const fullProfile = process.env.TAU_STAGE3_BUSINESS_STRESS === "1";
    const {
      sourceFile,
      sourceHash,
      directory,
      file,
      db,
      sourceId,
      generation,
      documents,
      openNative,
    } = await openBusinessBrowserFixture("web-lineage-browser");
    CardTable.buildCardFromContent(db, documents[0].content_id);
    const card = db.prepare("SELECT id,content_id FROM cards ORDER BY id LIMIT 1").get() as
      | { id: number; content_id: number }
      | undefined;
    if (!card) throw new Error("actual source card absent");
    const policies = fullProfile
        ? auditMainReplicationCatalog(readReplicationCatalog(db)).policies
        : webLineagePolicies(db),
      storeOptions = mainReplicaStoreOptions(policies, { content: contentReplicaProjection });
    const baseline = await ReplicaStore.open(
      new ReplicaDriver({}, file),
      { source: sourceId, epoch: "web-lineage", actor: "mobile" },
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      storeOptions
    );
    if (fullProfile) baseline.write(db => rememberMainReplicaProfile(db, baseline.profile));
    const checkpoint = baseline.checkpoint(),
      configuration = {
        sourceId,
        generation,
        epoch: "web-lineage",
        actor: "mobile",
        profileHash: baseline.profile.hash,
        tables: mainReplicaCaptureTables(policies),
      };
    baseline.close();
    const savedState = db.prepare("SELECT * FROM replica_state").get() as Record<string, unknown>;
    db.exec("DELETE FROM replica_state");
    let port = openNative();
    let desktop: ReplicaStore | undefined,
      full: ReplicaStore | undefined,
      sync: AutomaticReplicaSync | undefined,
      browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const server = await createBusinessBrowserServer(directory, relay.url, input =>
      port.request(input)
    );
    let calls = 0,
      faults = 0,
      reopens = 0,
      collisions = 0;
    const missing: { origin: string; anchor: string }[] = [];
    try {
      await port.request({ action: "configure", configuration });
      const keys = Object.keys(savedState);
      db.prepare(
        `INSERT INTO replica_state(${keys.join(",")})VALUES(${keys.map(() => "?").join(",")})`
      ).run(...Object.values(savedState));
      await db.backup(join(directory, "baseline.db"));
      const create = async (actor: string) => {
        const driver = new ReplicaDriver({}, join(directory, `${actor}.db`));
        if (fullProfile) initializeReplicaMainSchema(driver.db, actor);
        else driver.db.exec(schema);
        return ReplicaStore.open(
          driver,
          { source: sourceId, epoch: configuration.epoch, actor },
          policies,
          checkpoint,
          undefined,
          desktopReplicaCodecs,
          { ...storeOptions, eventWindow: actor === "full" ? false : undefined }
        );
      };
      desktop = await create("desktop");
      full = await create("full");
      const peer = desktop,
        managed = managedReplicaDatabase(peer);
      sync = new AutomaticReplicaSync(
        peer,
        new LoopbackReplicaProvider(relay.url, relay.token),
        1,
        600000
      );
      await sync.start();
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string")
        throw new Error("web verification server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "msedge",
      });
      const page = await browser.newPage(),
        errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/business.html`);
      await page.waitForFunction(() => Boolean(window.mobileBusiness), {}, { timeout: 30000 });
      await page.evaluate(input => window.mobileBusiness.open(input), {
        scope: { database: "library", configuration },
        options: { policies, maxBatches: 31 },
        relayToken: relay.token,
      });
      const flush = async () => {
        await page.evaluate(() => window.mobileBusiness.flush());
        await sync?.flush();
        await page.evaluate(() => window.mobileBusiness.flush());
      };
      const business = async (sql: string) => {
        calls++;
        return port.request({ action: "business", kind: "transaction", sql });
      };
      const targetDocument = peer.driver.db
        .prepare(
          "SELECT document_id FROM content_documents WHERE content_id=(SELECT content_id FROM cards WHERE id=?)"
        )
        .pluck()
        .get(card.id) as string;
      const targetCard = () =>
        Number(
          peer.driver.db
            .prepare(
              "SELECT c.id FROM cards c JOIN content_documents d ON d.content_id=c.content_id WHERE d.document_id=?"
            )
            .pluck()
            .get(targetDocument)
        );
      for (let round = 0; round < 12; round++) {
        const nativeBody = documents[round % 2],
          remoteBody = documents[(round + 1) % 2];
        const nativeSql = `INSERT INTO web_clip(create_time,update_time,content_id,url,title)VALUES(${1000 + round},${1000 + round},${nativeBody.content_id},'https://example.com/mobile/${round}','mobile-clip-${round}');INSERT INTO entity_lineage(src_kind,src_id,src_anchor,dst_kind,dst_id,relation,create_time)VALUES('web-clip',CAST(last_insert_rowid() AS TEXT),'mobile-${round}','card','${card.id}','clipped_from',${1000 + round});INSERT INTO web_link(create_time,update_time,title,url,source_type)VALUES(${1000 + round},${1000 + round},'mobile-link-${round}','https://example.com/native/${round}','remote');UPDATE contents SET ref_count=ref_count+1 WHERE id=${nativeBody.content_id};`;
        if (round % 4 === 0) {
          const count = db.prepare("SELECT count(*) FROM web_clip").pluck().get();
          await port.request({ action: "fail" });
          await expect(business(nativeSql)).rejects.toThrow("native capture fault");
          expect(db.prepare("SELECT count(*) FROM web_clip").pluck().get()).toBe(count);
          await port.request({ action: "resume" });
          faults++;
        }
        await business(nativeSql);
        const nativeId = Number(
          db.prepare("SELECT id FROM web_clip WHERE title=?").pluck().get(`mobile-clip-${round}`)
        );
        const peerContent = Number(
          peer.driver.db
            .prepare("SELECT content_id FROM content_documents WHERE document_id=?")
            .pluck()
            .get(remoteBody.document_id)
        );
        let remoteId = 0;
        managed.transaction(() => {
          const clip = WebClipTable.create(managed, {
            contentId: peerContent,
            title: `desktop-clip-${round}`,
            url: `https://example.com/desktop/${round}`,
          });
          remoteId = clip.id;
          managed.prepare("UPDATE contents SET ref_count=ref_count+1 WHERE id=?").run(peerContent);
          expect(
            EntityLineageTable.record(managed, {
              src: { kind: "web-clip", id: clip.id },
              dst: { kind: "card", id: targetCard() },
              relation: "clipped_from",
              srcAnchor: { messageIds: [`desktop-${round}`] },
            })
          ).toBe(true);
          WebLinkTable.create(managed, {
            title: `desktop-link-${round}`,
            url: `https://example.com/desktop/${round}`,
            sourceType: "remote",
          });
        })();
        if (nativeId === remoteId) collisions++;
        if (round % 3 === 0) {
          const missingId = 900000 + round;
          await business(
            `INSERT INTO entity_lineage(src_kind,src_id,src_anchor,dst_kind,dst_id,relation,create_time)VALUES('card','${missingId}','missing-mobile-${round}','card','${card.id}','derived',${2000 + round})`
          );
          EntityLineageTable.record(managed, {
            src: { kind: "card", id: missingId },
            dst: { kind: "card", id: targetCard() },
            relation: "derived",
            srcAnchor: { messageIds: [`missing-desktop-${round}`] },
          });
          missing.push(
            { origin: "mobile", anchor: `missing-mobile-${round}` },
            {
              origin: "desktop",
              anchor: JSON.stringify({ messageIds: [`missing-desktop-${round}`] }),
            }
          );
        }
        await sync.flush();
        if (round % 4 === 1) {
          const count = db.prepare("SELECT count(*) FROM entity_lineage").pluck().get();
          await port.request({
            action: "unmanaged",
            sql: "CREATE TEMP TRIGGER fail_lineage_receive BEFORE INSERT ON main.entity_lineage BEGIN SELECT RAISE(ABORT,'lineage receive fault');END",
          });
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "Native apply refused"
          );
          expect(db.prepare("SELECT count(*) FROM entity_lineage").pluck().get()).toBe(count);
          await port.request({ action: "unmanaged", sql: "DROP TRIGGER fail_lineage_receive" });
          faults++;
        }
        if (round % 4 === 2) {
          await page.evaluate(() => window.mobileBusiness.arm("lost"));
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "acknowledgement lost"
          );
          faults++;
        }
        if (round === 7) {
          await page.evaluate(() => window.mobileBusiness.arm("crash"));
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "exited 95"
          );
          await expect(port.close()).rejects.toThrow("exited 95");
          port = openNative();
          faults++;
          reopens++;
        }
        await flush();
        for (const connection of [db, peer.driver.db]) {
          const mapped = connection
            .prepare(
              "SELECT w.id,d.document_id FROM web_clip w JOIN content_documents d ON d.content_id=w.content_id WHERE w.title=?"
            )
            .safeIntegers(false)
            .get(`mobile-clip-${round}`) as { id: number; document_id: string };
          expect(mapped.document_id).toBe(nativeBody.document_id);
          const edge = connection
            .prepare(
              "SELECT s.title FROM entity_lineage l JOIN web_clip s ON s.id=l.src_id WHERE l.src_anchor=? AND l.src_kind='web-clip'"
            )
            .get(`mobile-${round}`) as { title: string };
          expect(edge.title).toBe(`mobile-clip-${round}`);
        }
        const nativeLink = Number(
            db.prepare("SELECT id FROM web_link WHERE title=?").pluck().get(`mobile-link-${round}`)
          ),
          desktopLink = Number(
            peer.driver.db
              .prepare("SELECT id FROM web_link WHERE title=?")
              .pluck()
              .get(`mobile-link-${round}`)
          );
        await business(
          `UPDATE web_link SET title='renamed-mobile-link-${round}',update_time=${3000 + round} WHERE id=${nativeLink}`
        );
        WebLinkTable.update(managed, {
          id: desktopLink,
          url: `https://example.com/moved/${round}`,
          sourceType: "remote",
        });
        await flush();
        expect(
          db.prepare("SELECT title,url,source_type FROM web_link WHERE id=?").get(nativeLink)
        ).toEqual({
          title: `renamed-mobile-link-${round}`,
          url: `https://example.com/moved/${round}`,
          source_type: "remote",
        });
        if (round % 3 === 0) {
          const current = Number(
            peer.driver.db
              .prepare("SELECT id FROM web_clip WHERE title=?")
              .pluck()
              .get(`mobile-clip-${round}`)
          );
          managed.transaction(() => {
            WebClipTable.remove(managed, current);
            managed
              .prepare("UPDATE contents SET ref_count=ref_count-1 WHERE id=?")
              .run(
                Number(
                  peer.driver.db
                    .prepare("SELECT content_id FROM content_documents WHERE document_id=?")
                    .pluck()
                    .get(nativeBody.document_id)
                )
              );
          })();
          await flush();
          expect(
            db
              .prepare("SELECT count(*) FROM entity_lineage WHERE src_anchor=?")
              .pluck()
              .get(`mobile-${round}`)
          ).toBe(1);
        }
        if (round % 4 === 3 && round !== 7) {
          await port.request({ action: "reopen" });
          reopens++;
          await flush();
        }
        expect(logical(db)).toEqual(logical(peer.driver.db));
      }
      expect(collisions).toBeGreaterThan(0);
      for (const frame of [...peer.frames()].reverse()) {
        await full.receive(frame);
        await full.receive(frame);
      }
      full.reconcile();
      expect(logical(db)).toEqual(logical(full.driver.db));
      const relations = (connection: Database.Database) =>
        connection
          .prepare(
            "SELECT src_kind,src_anchor,dst_kind,relation FROM entity_lineage ORDER BY src_anchor"
          )
          .all();
      expect(relations(db)).toEqual(relations(peer.driver.db));
      expect(relations(db)).toEqual(relations(full.driver.db));
      for (const connection of [db, peer.driver.db, full.driver.db]) {
        const missingRows = connection
          .prepare("SELECT src_id FROM entity_lineage WHERE relation='derived'")
          .all() as { src_id: string }[];
        expect(new Set(missingRows.map(row => row.src_id)).size).toBe(missing.length);
        for (const row of missingRows)
          expect(
            connection.prepare("SELECT count(*) FROM cards WHERE id=?").pluck().get(row.src_id)
          ).toBe(connection === db ? 0 : 0n);
        expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(connection.pragma("foreign_key_check")).toEqual([]);
      }
      expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
      expect(errors).toEqual([]);
      expect(sourceFileHash(sourceFile)).toBe(sourceHash);
      const diagnostics = await page.evaluate(() => window.mobileBusiness.diagnostics());
      await page.evaluate(() => window.mobileBusiness.close());
      await db.backup(join(directory, "final-native.db"));
      const report = {
        directory,
        sourceFile,
        sourceHash,
        rounds: 12,
        calls,
        faults,
        reopens,
        collisions,
        documents,
        missing,
        configuration,
        diagnostics,
        productionBrowser: true,
        fullDeclaredProfile: fullProfile,
        scopedLineageKinds: ["card", "article", "web-clip"],
        webClipReferencesMapped: true,
        weakMissingTargetsRemainDistinct: true,
        deletedTargetsKeepLineage: true,
        nativeDesktopAndFullReplayEqual: true,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/web-lineage-browser-latest.json"),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await sync?.stop();
      await browser?.close();
      await server.close();
      await relay.close();
      await port.close();
      desktop?.close();
      full?.close();
      if (db.open) db.close();
    }
  },
  900000
);
