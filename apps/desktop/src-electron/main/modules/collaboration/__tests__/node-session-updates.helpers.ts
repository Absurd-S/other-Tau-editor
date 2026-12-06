import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { createNodeDocument, NodeTree, type CollaborationSession } from "@tau/collaboration";
import { createTestDocument } from "@tau/collaboration/src/testing/node-document";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { CollaborationLocalStore } from "../local-store";
import { NodeSessionUpdates } from "../node-session-updates";
import { SqliteNodeSessionJournal } from "../../content-runtime/sqlite-node-session-journal";
import { ContentLocalState } from "../content-local-state";
import type { RuntimeSession } from "../types";

export async function setupNodeUpdates(cleanup: (() => void)[], typing = false) {
  const directory = mkdtempSync(join(tmpdir(), "tau-node-updates-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new CollaborationLocalStore(directory);
  cleanup.push(() => store.db.close());
  const state = new ContentLocalState(store.db);
  const definition = await prepareContentContract("example", {
    type: "example.source",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    collaboration: { textFields: ["code"] },
  });
  const doc = typing
    ? await createTestDocument(
        {
          title: "标题",
          bannerBg: "",
          bannerPosition: "center",
          content: [
            { type: "paragraph", collabId: "p1", children: [{ text: "原文" }] },
            { type: "paragraph", collabId: "p2", children: [{ text: "旁边" }] },
          ],
        },
        { documentId: "document", baselineId: "baseline", epoch: 0 }
      )
    : await createNodeDocument(
        { documentId: "document", baselineId: "baseline", epoch: 0 },
        {
          title: "标题",
          bannerBg: "",
          bannerPosition: "center",
          content: [
            {
              type: "example.source",
              collabId: "source",
              tauContract: definition.id,
              code: "原文",
              children: [{ text: "" }],
            },
          ],
        },
        { [definition.id]: definition.contract }
      );
  const peer = new NodeTree(new Y.Doc());
  Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(doc));
  cleanup.push(() => {
    doc.destroy();
    peer.dispose();
    peer.doc.destroy();
  });
  const info: CollaborationSession = {
    id: "document",
    title: "标题",
    ownerId: "local",
    role: "owner",
    status: "active",
    members: [],
    updatedAt: 0,
    serverUrl: "",
    connection: "connected",
    pending: false,
    leaving: false,
    mode: "local",
    ...(typing
      ? {
          source: {
            databaseName: "library",
            contentId: 7,
            contentCreatedAt: 1,
            librarySourceId: "library",
            contentDocumentId: "content",
          },
        }
      : {}),
  };
  store.create(info, doc);
  const session = { info, doc } as RuntimeSession;
  const queue = new NodeSessionUpdates(new SqliteNodeSessionJournal(store), state);
  const update = () => {
    const before = Y.encodeStateVector(peer.doc);
    peer.textField("source", "code").insert(2, "新增");
    return Y.encodeStateAsUpdate(peer.doc, before);
  };
  return { store, state, session, peer, queue, update };
}
