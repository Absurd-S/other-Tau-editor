import fs from "node:fs/promises";
import path from "node:path";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import type { TablePolicy } from "@tau/db-schema/replication";
import { LibraryRegistry } from "../../main/services/library-storage/registry";
import { publishDesktopReplicaLibrary } from "../../main/services/library-storage/replica-publication";

export type PublicationProcessSpec = Omit<
  Parameters<typeof publishDesktopReplicaLibrary>[0],
  "registry" | "registrations" | "check" | "signal" | "policies"
> & {
  readonly policies: Readonly<Record<string, TablePolicy>>;
  readonly records: readonly (readonly [string, string])[];
};

const [directory, operation] = process.argv.slice(2);
if (
  !directory ||
  !path.isAbsolute(directory) ||
  !["ready", "link", "marker-before", "marker-after", "registry-after", "resume"].includes(
    operation
  )
)
  throw new Error("invalid publication fixture scope");
async function run() {
  const input: PublicationProcessSpec = JSON.parse(
    await fs.readFile(path.join(directory, "process-spec.json"), "utf8")
  );
  const records = new Map(input.records);
  const registrations = new ReplicaRegistrations({
    async read(key) {
      return records.get(key);
    },
    async compare() {
      throw new Error("publication must not recreate registration");
    },
  });
  const name = input.name.endsWith(".db") ? input.name : input.name + ".db";
  const target = path.join(input.parent, name.slice(0, -3));
  const journal = path.join(input.profileDirectory, "replica-publications", input.id + ".json");
  const actualLink = fs.link.bind(fs),
    actualRename = fs.rename.bind(fs);
  fs.link = async (from, to) => {
    if (operation === "marker-before" && to === path.join(target, "library.json"))
      process.kill(process.pid, "SIGKILL");
    await actualLink(from, to);
    if (operation === "link" && to === path.join(target, name))
      process.kill(process.pid, "SIGKILL");
    if (operation === "marker-after" && to === path.join(target, "library.json"))
      process.kill(process.pid, "SIGKILL");
  };
  fs.rename = async (from, to) => {
    await actualRename(from, to);
    if (operation === "registry-after" && String(to).endsWith("library-locations.json"))
      process.kill(process.pid, "SIGKILL");
    if (
      operation === "ready" &&
      to === journal &&
      JSON.parse(await fs.readFile(to, "utf8")).phase === "ready"
    )
      process.kill(process.pid, "SIGKILL");
  };
  const registry = new LibraryRegistry({
    profileDirectory: () => input.profileDirectory,
    appDirectory: () => path.join(directory, "legacy"),
  });
  const result = await publishDesktopReplicaLibrary({
    ...input,
    registry,
    registrations,
    policies: () => input.policies,
    check: () => undefined,
  });
  process.stdout.write(JSON.stringify(result));
}
run().catch(error => {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
