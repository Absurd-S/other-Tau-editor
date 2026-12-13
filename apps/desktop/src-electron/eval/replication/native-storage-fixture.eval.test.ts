// @vitest-environment node
import { it, expect } from "vitest";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";

it.runIf(process.env.TAU_NATIVE_STORAGE_FIXTURE === "1")(
  "构造隔离的多正文与资源来源，供原生存储压力验证",
  async () => {
    const root = resolve("../../output/replica-business/native-source"),
      resources = join(root, "resources");
    mkdirSync(resources, { recursive: true });
    const icons = resolve("../mobile/src-tauri/icons");
    const files = readdirSync(icons).filter(file => file.endsWith(".png"));
    for (const file of files) copyFileSync(join(icons, file), join(resources, file));
    const db = new Database(join(root, "main.db"));
    try {
      db.exec(schema);
      const paragraph = await prepareContentContract("tau.paragraph", {
        type: "paragraph",
        dataVersion: 1,
        kind: "block",
      });
      const image = await prepareContentContract("tau.image", {
        type: "image",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
        resources: [{ path: "url", kind: "image", preview: "previewUrl" }],
      });
      db.transaction(() => {
        for (let id = 1; id <= 3; id++) {
          db.prepare(
            "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(?,?,?,'[]',0,1)"
          ).run(id, id, id);
          const icon = files[id];
          if (!icon) throw new Error("missing icon");
          ContentDocumentTable.commit(
            db,
            id,
            {
              documentId: randomUUID(),
              content: [
                {
                  type: "paragraph",
                  collabId: "paragraph",
                  tauContract: paragraph.id,
                  children: [{ type: "formatted", text: "资料库中的移动编辑记录 " + id }],
                },
                {
                  type: "image",
                  collabId: "image",
                  tauContract: image.id,
                  url: join(resources, icon),
                  children: [{ type: "formatted", text: "" }],
                },
              ],
              contracts: { [paragraph.id]: paragraph.contract, [image.id]: image.contract },
            },
            { installDocument: true, count: 0 }
          );
        }
      })();
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
  }
);
