import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const root = fileURLToPath(new URL("../../output/replica-business/", import.meta.url));
const source = resolve(
  JSON.parse(readFileSync(join(root, "mobile-resource-input-latest.json"), "utf8")).directory,
  "main.db"
);
if (relative(root, source).startsWith("..")) throw new Error("Expected isolated business material");
const directory = join(root, "native-scale", randomUUID());
mkdirSync(directory, { recursive: true });
const size = Number(process.argv[2]);
if (![10, 100, 300, 1024, 2048].includes(size)) throw new Error("Unknown validation size");
const path = join(directory, "main.db");
copyFileSync(source, path);
const db = new DatabaseSync(path);
try {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE");
  const ids = db
    .prepare("SELECT content_id FROM content_document_states ORDER BY content_id")
    .all();
  if (
    !ids.length ||
    !db.prepare("SELECT 1 FROM content_history_versions").get() ||
    !db.prepare("SELECT 1 FROM resource_blobs").get()
  )
    throw new Error("Missing body history or resources");
  const group = db
    .prepare("INSERT INTO todo_group(title,create_time,update_time) VALUES('归档核对',1,1)")
    .run().lastInsertRowid;
  const task = db.prepare(
    "INSERT INTO todo_item(group_id,title,description_content_id,create_time,update_time) VALUES(?,?,?,?,?)"
  );
  const record = db.prepare(
    "INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES(?,'fixture.reading','reading-notes',?,?,?)"
  );
  const entity = db.prepare(
    "INSERT INTO plugin_entities(plugin_id,kind,key,title,content_id,create_time,update_time) VALUES('fixture.reading','reading',?,?,?,?,?)"
  );
  for (const { content_id: id } of ids) entity.run(String(id), "调研材料 " + id, id, id, id);
  let i = 0;
  const titles = ["目录校对", "原始材料核验", "版本记录", "批注整理", "引用复查"];
  while (statSync(path).size < size * 1024 * 1024) {
    db.exec("BEGIN");
    for (let j = 0; j < 64; j++) {
      const id = ids[i % ids.length].content_id;
      const title = titles[i % titles.length] + " " + i;
      task.run(group, title, id, i, i);
      const chapters = Array.from({ length: 96 }, (_, k) => ({
        page: 96 * i + k + 1,
        heading: titles[(i + k) % titles.length],
        note: `第 ${i + 1} 册，第 ${k + 1} 节。将目录中的引用与正文、历史版本及附件逐一核对，标注修订时间和差异原因。`,
      }));
      record.run(randomUUID(), JSON.stringify({ title, chapters }), i, i);
      i++;
    }
    db.exec("COMMIT");
  }
  if (
    db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw new Error("Invalid material");
  console.log(
    JSON.stringify({
      path,
      bytes: statSync(path).size,
      records: i,
      documents: ids.length,
      history: db.prepare("SELECT count(*) n FROM content_history_versions").get().n,
    })
  );
} finally {
  db.close();
}
