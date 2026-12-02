// @vitest-environment node
import { host, resetAfterEach } from "../collaboration/__tests__/manager-node-document.mocks";
import { afterEach, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { readDocumentIdentity } from "@tau/collaboration";
import { setup } from "../collaboration/__tests__/manager-node-document.helpers";
import { sourceDraftKey } from "../collaboration/content-local-state";
import { ContentDocumentTable } from "../tables/content-document";
import { ClosedCacheRecoveryDiscovery } from "./cache-recovery-discovery";

afterEach(resetAfterEach);
async function source() {
  const contract = await prepareContentContract("discovery", {
    type: "source",
    kind: "block",
    isVoid: true,
    dataVersion: 1,
    collaboration: { textFields: ["code"] },
  });
  const f = await setup(false, undefined, {
    documentId: "closed-source",
    contracts: { [contract.id]: contract.contract },
    content: [
      {
        type: "source",
        collabId: "source",
        tauContract: contract.id,
        code: "原始源码",
        children: [{ text: "" }],
      },
    ],
  });
  await f.sessionRuntime.prepareContent({ db: f.db, name: "library" }, 7);
  const session = f.localSessions.get(f.localId);
  if (!session) throw new Error("fixture session missing");
  return { ...f, session };
}

it("后台从归档发现关闭正文，资料库改名后仍按稳定来源保存", async () => {
  const f = await source(),
    identity = {
      ...readDocumentIdentity(f.session.doc),
      documentId: f.localId,
      workspaceId: "library",
    };
  f.localState.saveInputDraft(identity, "lost-view", {
    nodeId: "source",
    field: "code",
    value: "关闭后恢复的源码",
    revision: "old",
    sequence: 1,
  });
  f.localStore.set(sourceDraftKey("lost-view", "source", "code"), {
    value: "原始源码",
    sequence: 1,
  });
  f.localStore.metadata(f.session.info);
  f.sessionRuntime.releaseReplacedSession(f.session, "旧会话让位");
  expect(f.localStore.list()).toEqual([]);
  expect(f.localSessions.size).toBe(0);
  expect(f.db.prepare("SELECT * FROM content_document_intents").all()).toEqual([]);
  host.databases.delete("library");
  host.databases.set("renamed", f.db);
  const output =
    process.env.TAU_CACHE_DISCOVERY_OUTPUT &&
    join(process.env.TAU_CACHE_DISCOVERY_OUTPUT, "desktop");
  const snapshot = async (stage: string) => {
    if (!output) return;
    mkdirSync(output, { recursive: true });
    await f.localStore.db.backup(join(output, `${stage}-cache.db`));
    await f.db.backup(join(output, `${stage}-main.db`));
  };
  await snapshot("before");
  const page = await f.sessionRuntime.preparePendingContent();
  expect(page?.results).toContainEqual(
    expect.objectContaining({ status: "prepared", contentId: 7, pending: false })
  );
  expect(ContentDocumentTable.read(f.db, 7)?.content[0].code).toBe("关闭后恢复的源码");
  expect(
    f.localStore.db.prepare("SELECT * FROM cache_recovery_sources").all().length
  ).toBeGreaterThan(0);
  await snapshot("restored");
});

it("损坏原包按页保留，后面的有效来源仍可发现且出生变化不定位旧稿", async () => {
  const f = await source();
  for (let i = 0; i < 6; i++) {
    f.localStore.compact(f.localId, f.session.doc);
    f.localStore.metadata(f.session.info);
    f.localStore.discard(f.localId, "原件分页");
    f.localStore.create(f.session.info, f.session.doc);
  }
  const originals = f.localStore.db
    .prepare("SELECT id FROM recovery_records WHERE table_name='sessions' ORDER BY id")
    .all() as { id: string }[];
  expect(originals.length).toBe(6);
  for (const row of originals.slice(0, -1)) {
    const part = f.localStore.db
      .prepare("SELECT data FROM recovery_record_parts WHERE record_id=? AND part_index=0")
      .pluck()
      .get(row.id) as Buffer;
    const damaged = Buffer.from(part);
    damaged[damaged.length - 1] ^= 1;
    f.localStore.db
      .prepare("UPDATE recovery_record_parts SET data=? WHERE record_id=? AND part_index=0")
      .run(damaged, row.id);
  }
  const bytes = f.localStore.db
      .prepare("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index")
      .all(),
    discovery = new ClosedCacheRecoveryDiscovery(f.localStore);
  await discovery.index(() => undefined);
  await discovery.index(() => undefined);
  expect(discovery.page(f.db)).toEqual([7]);
  f.db.exec("UPDATE contents SET create_time=2 WHERE id=7");
  expect(discovery.page(f.db)).toEqual([]);
  expect(
    f.localStore.db
      .prepare("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index")
      .all()
  ).toEqual(bytes);
  expect(
    f.localStore.db.prepare("SELECT id FROM cache_recovery_batches WHERE status='pending'").all()
  ).toHaveLength(6);
});
