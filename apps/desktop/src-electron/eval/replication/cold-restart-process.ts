import { readFileSync } from "node:fs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import { transferableAbortController } from "node:util";
import type { TablePolicy } from "@tau/db-schema/replication";

const [filename, mode, operation] = process.argv.slice(2);
if (!filename || !mode) throw new Error("missing cold restart fixture scope");
const input = JSON.parse(readFileSync(filename, "utf8")) as {
  database: string;
  binding: string;
  url: string;
  token: string;
  policies: Record<string, TablePolicy>;
};
const driver = new ReplicaDriver({ nativeBinding: input.binding }, input.database);
async function run() {
  const state = driver.db
    .prepare("SELECT source_id,epoch,actor_id FROM replica_state WHERE id='main'")
    .get() as { source_id: string; epoch: string; actor_id: string };
  const store = await ReplicaStore.open(
    driver,
    { source: state.source_id, epoch: state.epoch, actor: state.actor_id },
    input.policies,
    undefined,
    undefined,
    undefined,
    { initialization: "resume" }
  );
  const provider = new HttpReplicaProvider(input.url, input.token, {
    createAbortController: transferableAbortController,
  });
  const sync = new AutomaticReplicaSync(
    store,
    {
      get: provider.get.bind(provider),
      putImmutable: provider.putImmutable.bind(provider),
      list: provider.list.bind(provider),
      changes: provider.changes.bind(provider),
    },
    1,
    60_000
  );
  if (operation)
    store.write(db => db.prepare("UPDATE notes SET body=? WHERE title='edited'").run(operation));
  try {
    await sync.start();
    if (mode === "crash-after-sync") process.exit(98);
  } catch (error) {
    if (mode === "crash-on-failure") process.exit(97);
    throw error;
  } finally {
    await sync.stop();
    store.close();
  }
}
run().catch(error => {
  if (driver.db.open) driver.close();
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
