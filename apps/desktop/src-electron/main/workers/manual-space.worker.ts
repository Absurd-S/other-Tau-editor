import { parentPort, workerData } from "node:worker_threads";
import { statSync } from "node:fs";
import Database from "better-sqlite3";
import { optimizeSpace } from "../modules/database-replication/manual-space";

async function run() {
  const { file, control, dev, ino } = workerData;
  const db = new Database(file, { fileMustExist: true, timeout: 0 });
  try {
    const current = statSync(file, { bigint: true });
    if (current.dev !== dev || current.ino !== ino) throw Error("SPACE_REPLACED");
    return await optimizeSpace(db, control, progress => parentPort!.postMessage({ progress }));
  } finally {
    db.close();
  }
}
run().then(
  result => parentPort!.postMessage({ result }),
  () => parentPort!.postMessage({ failed: true })
);
